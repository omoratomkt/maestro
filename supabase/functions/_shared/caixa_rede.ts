// deno-lint-ignore-file no-explicit-any
// Conexão com a caixa própria. As bibliotecas são carregadas só na hora do uso, para não pesar nas funções que não mexem com email.
import { caixaDe, devolvidos, ehAvisoDeEntrega, ehRespostaAutomatica, htmlParaTexto, type Caixa, type Mensagem, textoDaResposta } from './caixa.ts'
import { getCredentials } from './credentials.ts'
import { executarEvento, registrarEvento } from './eventos.ts'
import { notificar } from './notify.ts'
import { suprimir } from './suppression.ts'
import { errMessage, type SB } from './util.ts'

/** Quanto para trás a leitura olha. O que já foi tratado é reconhecido pelo id da mensagem. */
const DIAS_DE_LEITURA = 3
const MAX_BYTES = 200_000

async function transporte(c: Caixa) {
  const { default: nodemailer } = await import('npm:nodemailer@7')
  return nodemailer.createTransport({
    host: c.smtp_host,
    port: c.smtp_port,
    secure: c.smtp_port === 465,
    auth: { user: c.email, pass: c.senha },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  })
}

async function imap(c: Caixa) {
  const { ImapFlow } = await import('npm:imapflow@1')
  const cliente = new ImapFlow({ host: c.imap_host, port: c.imap_port, secure: true, auth: { user: c.email, pass: c.senha }, logger: false, connectionTimeout: 15_000, socketTimeout: 30_000 })
  // Sem este ouvinte, uma queda de conexão derruba a função inteira.
  cliente.on('error', (e: unknown) => console.error('imap', errMessage(e)))
  await cliente.connect()
  return cliente
}

export async function enviarPelaCaixa(c: Caixa, m: Mensagem): Promise<void> {
  const t = await transporte(c)
  try {
    await t.sendMail(m)
  } finally {
    t.close()
  }
}

/** Entra na caixa pelos dois lados, sem enviar nem ler nenhuma mensagem. */
export async function testarCaixa(sb: SB, workspace_id: string): Promise<{ ok: boolean; detalhe: string }> {
  const c = caixaDe(await getCredentials(sb, workspace_id, 'email_caixa'))
  const falhas: string[] = []
  try {
    const t = await transporte(c)
    await t.verify()
    t.close()
  } catch (e) {
    falhas.push(`envio (${c.smtp_host}:${c.smtp_port}): ${errMessage(e)}`)
  }
  try {
    const i = await imap(c)
    await i.logout()
  } catch (e) {
    falhas.push(`leitura (${c.imap_host}:${c.imap_port}): ${errMessage(e)}`)
  }
  if (falhas.length) return { ok: false, detalhe: `Falhou no ${falhas.join(' e na ')}` }
  return { ok: true, detalhe: `Conectado em ${c.email}: envio e leitura funcionando.` }
}

export interface RelatorioCaixa {
  olhadas: number
  respostas: number
  automaticas: number
  devolvidas: number
}

const ids = (texto: string): string[] => texto.match(/<[^<>\s]+>/g) ?? []

/** Prospect para quem NÓS enviamos email: primeiro pelo fio da conversa, depois pelo endereço de quem escreveu. */
async function deQuem(sb: SB, ws: string, referencias: string[], remetente: string): Promise<string | null> {
  const enviados = () => sb.from('prospect_interacoes').select('prospects!inner(email, workspace_id)').eq('canal', 'email').eq('direcao', 'out').eq('prospects.workspace_id', ws)
  if (referencias.length) {
    const { data } = await enviados().in('metadata->>email_message_id', referencias.slice(-20)).limit(1)
    const email = (data?.[0] as any)?.prospects?.email
    if (email) return email
  }
  // "_" e "%" são curingas no ilike: escapados para o endereço valer ao pé da letra.
  const { data } = await enviados().ilike('prospects.email', remetente.replace(/[\\%_]/g, '\\$&')).limit(1)
  return (data?.[0] as any)?.prospects?.email ?? null
}

async function jaTratada(sb: SB, ws: string, message_id: string): Promise<boolean> {
  const { data } = await sb.from('prospect_interacoes').select('id, prospects!inner(workspace_id)').eq('metadata->>message_id', message_id).eq('prospects.workspace_id', ws).limit(1)
  return Boolean(data?.length)
}

/** Endereço que não existe: entra na supressão e nada mais sai para ele. Só vale para quem nós de fato procuramos. */
async function tratarDevolucao(sb: SB, ws: string, fonte: string): Promise<number> {
  let n = 0
  for (const email of devolvidos(fonte)) {
    const dono = await deQuem(sb, ws, [], email)
    if (!dono) continue
    const { data: ps } = await sb.from('prospects').select('id').eq('workspace_id', ws).ilike('email', email.replace(/[\\%_]/g, '\\$&'))
    await suprimir(sb, ws, { email }, 'Email devolvido: o endereço recusou a entrega', 'resposta')
    for (const p of ps ?? []) await sb.from('fila_acoes').update({ status: 'cancelada', erro_execucao: 'Email devolvido' }).eq('prospect_id', p.id).eq('canal', 'email').in('status', ['pendente', 'aprovada'])
    n++
  }
  return n
}

async function lerUma(sb: SB, ws: string, c: Caixa, rel: RelatorioCaixa, temTempo: () => boolean) {
  const { default: PostalMime } = await import('npm:postal-mime@2')
  const cliente = await imap(c)
  try {
    const trava = await cliente.getMailboxLock('INBOX', { readOnly: true })
    try {
      const uids = await cliente.search({ since: new Date(Date.now() - DIAS_DE_LEITURA * 86400e3) }, { uid: true })
      if (!uids || !uids.length) return
      // Primeiro só os cabeçalhos; o conteúdo é baixado apenas do que é conversa do Maestro.
      const lista: any[] = []
      for await (const m of cliente.fetch(uids, { uid: true, envelope: true, headers: ['in-reply-to', 'references', 'auto-submitted', 'x-autoreply', 'x-autorespond', 'precedence'] }, { uid: true })) lista.push(m)

      for (const m of lista) {
        if (!temTempo()) break
        rel.olhadas++
        const remetente = String(m.envelope?.from?.[0]?.address ?? '').toLowerCase()
        const message_id: string = m.envelope?.messageId ?? `imap:${c.email}:${m.uid}`
        if (!remetente || remetente === c.email) continue
        const cabecalhos = m.headers ? new TextDecoder().decode(m.headers) : ''
        const baixar = async (): Promise<string> => {
          const r: any = await cliente.fetchOne(String(m.uid), { source: { maxLength: MAX_BYTES } }, { uid: true })
          return r?.source ? new TextDecoder().decode(r.source) : ''
        }
        if (ehAvisoDeEntrega(remetente)) {
          rel.devolvidas += await tratarDevolucao(sb, ws, await baixar())
          continue
        }
        const referencias = ids(cabecalhos)
        const lead_email = await deQuem(sb, ws, referencias, remetente)
        if (!lead_email || (await jaTratada(sb, ws, message_id))) continue
        if (ehRespostaAutomatica(cabecalhos)) {
          rel.automaticas++
          continue
        }
        const lida = await PostalMime.parse(await baixar())
        const texto = textoDaResposta(lida.text || htmlParaTexto(lida.html ?? ''))
        const evento = await registrarEvento(
          sb,
          ws,
          'email',
          JSON.stringify({
            event_type: 'caixa_reply',
            lead_email,
            from: remetente,
            reply_text: texto || '[mensagem sem texto]',
            message_id,
            reply_subject: m.envelope?.subject ?? '',
            references: referencias.join(' '),
          }),
        )
        await executarEvento(sb, evento)
        rel.respostas++
      }
    } finally {
      trava.release()
    }
  } finally {
    await cliente.logout().catch(() => {})
  }
}

/** Chamado a cada rodada do agent-loop. Falha em uma caixa avisa o operador (uma vez por dia) e não para o ciclo. */
export async function lerCaixas(sb: SB, opcoes: { temTempo?: () => boolean } = {}): Promise<RelatorioCaixa & { erros: string[] }> {
  const rel = { olhadas: 0, respostas: 0, automaticas: 0, devolvidas: 0, erros: [] as string[] }
  const temTempo = opcoes.temTempo ?? (() => true)
  const { data } = await sb.from('integracoes').select('workspace_id').eq('tipo', 'email_caixa').eq('ativo', true)
  for (const i of data ?? []) {
    if (!temTempo()) break
    try {
      await lerUma(sb, i.workspace_id, caixaDe(await getCredentials(sb, i.workspace_id, 'email_caixa')), rel, temTempo)
    } catch (e) {
      rel.erros.push(errMessage(e))
      await notificar(sb, i.workspace_id, {
        tipo: 'caixa_indisponivel',
        chave: `${i.workspace_id}:${new Date().toISOString().slice(0, 10)}`,
        assunto: 'O Maestro não consegue ler a sua caixa de email',
        titulo: 'Respostas por email não estão chegando ao Maestro',
        linhas: [`Motivo: ${errMessage(e).slice(0, 300)}`, 'Confira o endereço e a senha em Setup → Integrações → Email (caixa própria) e use "Testar conexão". Enquanto isso, olhe a caixa direto no webmail.'],
        link: '/setup',
      }).catch(() => {})
    }
  }
  return rel
}
