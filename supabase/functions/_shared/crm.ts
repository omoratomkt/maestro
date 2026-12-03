// deno-lint-ignore-file no-explicit-any
// Cliente do CRM (morato-crm). O Maestro conversa com o lead; o CRM é o funil e o registro. Contrato fechado com o CRM em 03/11/2026:
//   · POST maestro-lead           entrega/atualiza o lead com o briefing (idempotente por id_externo = prospects.id)
//   · POST contato-conhecido      pergunta se um contato pode ser abordado (só antes do PRIMEIRO contato)
//   · POST maestro-descadastro    avisa que um contato pediu para sair
// Toda chamada leva Authorization: Bearer <token>, X-Timestamp (segundos) e X-Assinatura (HMAC-SHA256 hex de "<timestamp>.<corpo>").
// O que sai passa por uma fila (crm_sincronizacao) com reenvio: o CRM fora do ar nunca perde um lead nem um descadastro.
// Integração `morato_crm` do workspace: base_url, token, signing_secret_out (Maestro → CRM), signing_secret_in (CRM → Maestro), iara_url_secret (relay).
import { getCredentials } from './credentials.ts'
import { hmacHex, sha256Hex } from './hmac.ts'
import { notificar } from './notify.ts'
import { mascarar } from './segredos.ts'
import { telefoneCanonico } from './telefone.ts'
import { errMessage, type SB } from './util.ts'

export const MAX_TENTATIVAS_CRM = 50
const TIMEOUT_MS = 8000
const LIMITE_BRIEFING = 20_000

export interface ConfigCrm {
  base_url: string
  token: string
  assinatura_saida: string
}

export type CanalContato = 'whatsapp' | 'email' | 'instagram' | 'linkedin'
export interface Contato {
  canal: CanalContato
  valor: string
}
export type Motivo = 'qualificado' | 'reuniao' | 'objecao' | 'escalada' | 'descadastro' | 'sem_resposta'
/** Quando duas mudanças esperam na fila, vale o motivo que mais exige atenção da equipe. */
const PRIORIDADE: Record<Motivo, number> = { qualificado: 5, escalada: 4, reuniao: 3, objecao: 2, descadastro: 1, sem_resposta: 1 }

export interface RespostaCrm {
  status: number // 0 = sem resposta (rede, tempo esgotado)
  corpo: any
  erro?: string
}

/** Configuração da integração com o CRM, ou null se não houver (a integração é opcional). */
export async function configCrm(sb: SB, workspace_id: string): Promise<ConfigCrm | null> {
  let c: Record<string, string>
  try {
    c = await getCredentials(sb, workspace_id, 'morato_crm')
  } catch {
    return null
  }
  if (!c.base_url?.trim() || !c.token?.trim() || !c.signing_secret_out?.trim()) return null
  return { base_url: c.base_url.trim(), token: c.token.trim(), assinatura_saida: c.signing_secret_out.trim() }
}

export async function chamarCrm(cfg: ConfigCrm, funcao: 'maestro-lead' | 'contato-conhecido' | 'maestro-descadastro', corpo: unknown, opts: { teste?: boolean; timeoutMs?: number } = {}): Promise<RespostaCrm> {
  const raw = JSON.stringify(corpo)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const assinatura = await hmacHex(cfg.assinatura_saida, `${timestamp}.${raw}`)
  try {
    const res = await fetch(`${cfg.base_url.replace(/\/+$/, '')}/${funcao}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.token}`,
        'X-Timestamp': timestamp,
        'X-Assinatura': assinatura,
        ...(opts.teste ? { 'X-Modo-Teste': '1' } : {}),
      },
      body: raw,
      signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS),
    })
    return { status: res.status, corpo: await res.json().catch(() => null) }
  } catch (e) {
    return { status: 0, corpo: null, erro: errMessage(e) }
  }
}

/** ok: entregue · reenviar: tentar de novo mais tarde (CRM fora do ar, limite) · rejeitado: não adianta repetir. */
export function classificar(status: number): 'ok' | 'reenviar' | 'rejeitado' {
  if (status >= 200 && status < 300) return 'ok'
  if (status === 0 || status === 429 || status >= 500) return 'reenviar'
  return 'rejeitado'
}

const esperaMinutos = (tentativas: number) => Math.min(5 * 3 ** Math.max(0, tentativas - 1), 60)

// ───────────────────────────── contatos

const slugHandle = (h: string) => h.trim().replace(/^@/, '').toLowerCase()

/** Os identificadores do prospect, na forma do contrato (telefone canônico, email em minúsculas, @ sem arroba). */
export function contatosDoProspect(p: any): Contato[] {
  const out: Contato[] = []
  const tel = telefoneCanonico(p.whatsapp)
  if (tel) out.push({ canal: 'whatsapp', valor: tel })
  if (p.email?.trim()) out.push({ canal: 'email', valor: p.email.trim().toLowerCase() })
  if (p.instagram_handle?.trim()) out.push({ canal: 'instagram', valor: slugHandle(p.instagram_handle) })
  if (p.linkedin_url?.trim()) out.push({ canal: 'linkedin', valor: p.linkedin_url.trim() })
  return out
}

// ───────────────────────────── consulta antes do primeiro contato

export type ResultadoConsulta =
  | { resultado: 'sem_crm' }
  | { resultado: 'liberado' }
  | { resultado: 'bloqueado'; categoria: string; canal: string; valor: string }
  | { resultado: 'indisponivel'; detalhe: string; autenticacao: boolean }

/** Pergunta ao CRM se o prospect pode ser abordado. Qualquer dúvida (CRM fora do ar, resposta estranha) é "indisponível": não se faz o primeiro contato. */
export async function consultarContatos(sb: SB, workspace_id: string, p: any): Promise<ResultadoConsulta> {
  const cfg = await configCrm(sb, workspace_id)
  if (!cfg) return { resultado: 'sem_crm' }
  const contatos = contatosDoProspect(p)
  if (!contatos.length) return { resultado: 'liberado' }
  const r = await chamarCrm(cfg, 'contato-conhecido', { contatos })
  if (r.status === 401) return { resultado: 'indisponivel', detalhe: 'o CRM recusou a autenticação', autenticacao: true }
  if (classificar(r.status) !== 'ok' || !Array.isArray(r.corpo?.resultados)) {
    return { resultado: 'indisponivel', detalhe: r.status ? `o CRM respondeu ${r.status}` : (r.erro ?? 'sem resposta do CRM'), autenticacao: false }
  }
  const bloqueado = r.corpo.resultados.find((x: any) => x?.pode_abordar !== true)
  if (bloqueado) return { resultado: 'bloqueado', categoria: String(bloqueado.categoria ?? 'desconhecida'), canal: String(bloqueado.canal ?? ''), valor: String(bloqueado.valor ?? '') }
  return { resultado: 'liberado' }
}

// ───────────────────────────── lead e briefing

const STATUS_REUNIAO: Record<string, 'marcada' | 'cancelada'> = { agendada: 'marcada', cancelada: 'cancelada' }

/** Briefing do Maestro (campos estruturados) em texto corrido para o CRM. Passa pelo mascarador de segredos. */
export function briefingEmTexto(briefing: any, proximoPasso: string | null | undefined, linhas: string[] = []): string {
  const b = briefing ?? {}
  const partes: string[] = []
  if (b.origem) partes.push(`Origem: ${b.origem}`)
  if (b.dor_principal) partes.push(`Dor principal: ${b.dor_principal}`)
  if (b.budget || b.timeline) partes.push(`Orçamento: ${b.budget || 'não informado'} · Prazo: ${b.timeline || 'não informado'}`)
  if (typeof b.e_decisor === 'boolean') partes.push(`Decisor: ${b.e_decisor ? 'sim' : 'não confirmado'}`)
  if (b.sentimento) partes.push(`Sentimento: ${b.sentimento}`)
  if (Array.isArray(b.objecoes) && b.objecoes.length) partes.push(`Objeções: ${b.objecoes.join('; ')}`)
  if (b.resumo_conversa) partes.push(`Resumo da conversa: ${b.resumo_conversa}`)
  if (Array.isArray(b.pontos_chave) && b.pontos_chave.length) partes.push(`Pontos-chave:\n${b.pontos_chave.map((x: string) => `- ${x}`).join('\n')}`)
  if (proximoPasso) partes.push(`Próximo passo: ${proximoPasso}`)
  partes.push(...linhas)
  return mascarar(partes.join('\n')).texto.slice(0, LIMITE_BRIEFING)
}

export interface ExtraLead {
  /** Linhas acrescentadas ao fim do briefing (ex.: motivo da escalada). */
  linhas?: string[]
  /** Evento de reunião que originou a atualização ('alterada' só vem do webhook do Cal.com). */
  reuniao?: 'marcada' | 'alterada' | 'cancelada'
}

/** Corpo do maestro-lead para este prospect, ou null se ele ainda não é lead ou não tem nenhum contato. */
export async function montarLead(sb: SB, prospect_id: string, motivo?: Motivo, extra: ExtraLead = {}): Promise<any | null> {
  const { data: p } = await sb.from('prospects').select('*').eq('id', prospect_id).maybeSingle()
  if (!p) return null
  const { data: lead } = await sb.from('leads_qualificados').select('*').eq('prospect_id', prospect_id).maybeSingle()
  if (!lead) return null
  const { data: c } = await sb.from('campanhas').select('nome').eq('id', p.campanha_id).maybeSingle()
  const { data: estado } = await sb.from('prospect_estado').select('contexto_resumo').eq('prospect_id', prospect_id).maybeSingle()

  const contatos = contatosDoProspect(p)
  if (!contatos.length) return null
  const porCanal = (canal: CanalContato) => contatos.find((x) => x.canal === canal)?.valor
  const canalPrincipal: CanalContato = (['whatsapp', 'email', 'instagram', 'linkedin'] as CanalContato[]).includes(p.canal_principal) && porCanal(p.canal_principal) ? p.canal_principal : contatos[0].canal

  const linhas = [...(extra.linhas ?? [])]
  if (estado?.contexto_resumo && (motivo === 'escalada' || motivo === 'sem_resposta')) linhas.push(`Situação: ${estado.contexto_resumo}`)

  const corpo: any = {
    id_externo: p.id,
    nome: (p.nome_contato || p.nome_empresa || 'Sem nome').slice(0, 200),
    canal_principal: canalPrincipal,
    empresa: p.nome_empresa?.slice(0, 200),
    briefing: briefingEmTexto(lead.briefing, lead.proximo_passo, linhas),
  }
  const tel = porCanal('whatsapp')
  if (tel) corpo.telefone = tel
  const email = porCanal('email')
  if (email) corpo.email = email
  const insta = porCanal('instagram')
  if (insta) corpo.instagram = `@${insta}`
  const linkedin = porCanal('linkedin')
  if (linkedin) corpo.linkedin_url = linkedin
  if (c?.nome) corpo.campanha = c.nome
  if (typeof lead.score_temperatura === 'number') corpo.temperatura = Math.min(Math.max(Math.round(lead.score_temperatura), 1), 10)
  if (motivo) corpo.motivo = motivo

  const statusReuniao = extra.reuniao ?? STATUS_REUNIAO[lead.status_reuniao ?? '']
  if (statusReuniao && lead.calcom_booking_id && lead.reuniao_em) {
    corpo.reuniao = { id_cal: lead.calcom_booking_id, inicio: new Date(lead.reuniao_em).toISOString(), status: statusReuniao }
  }
  return corpo
}

// ───────────────────────────── fila de saída

interface LinhaFila {
  id: string
  workspace_id: string
  funcao: 'lead' | 'descadastro'
  chave: string
  payload: any
  payload_hash: string
  status: string
  tentativas: number
}

async function enfileirar(sb: SB, workspace_id: string, funcao: 'lead' | 'descadastro', chave: string, payload: any): Promise<LinhaFila | null> {
  const { data: atual } = await sb.from('crm_sincronizacao').select('payload, payload_hash, status').eq('workspace_id', workspace_id).eq('funcao', funcao).eq('chave', chave).maybeSingle()
  // Mudança que ainda não foi enviada: mantém o motivo mais importante entre a antiga e a nova.
  if (funcao === 'lead' && atual && atual.status !== 'enviado' && atual.payload?.motivo) {
    const antigo = PRIORIDADE[atual.payload.motivo as Motivo] ?? 0
    const novo = payload.motivo ? PRIORIDADE[payload.motivo as Motivo] ?? 0 : 0
    if (antigo > novo) payload = { ...payload, motivo: atual.payload.motivo }
  }
  const payloadHash = await sha256Hex(JSON.stringify(payload))
  if (funcao === 'descadastro' && atual) return null // mesmo contato: já foi (ou está na fila) avisado
  if (funcao === 'lead' && atual && atual.payload_hash === payloadHash && atual.status === 'enviado') return null // nada mudou desde o último envio
  const { data, error } = await sb
    .from('crm_sincronizacao')
    .upsert(
      { workspace_id, funcao, chave, payload, payload_hash: payloadHash, status: 'pendente', tentativas: 0, proxima_tentativa_em: new Date().toISOString(), erro: null, atualizado_em: new Date().toISOString() },
      { onConflict: 'workspace_id,funcao,chave' },
    )
    .select('id, workspace_id, funcao, chave, payload, payload_hash, status, tentativas')
    .single()
  if (error || !data) throw new Error(`Falha ao enfileirar para o CRM: ${error?.message ?? 'sem retorno'}`)
  return data as LinhaFila
}

async function avisarRejeicao(sb: SB, linha: LinhaFila, r: RespostaCrm) {
  const codigo = r.corpo?.erro ? String(r.corpo.erro) : ''
  const nome = linha.payload?.nome ?? linha.chave
  const linhas =
    r.status === 401
      ? ['O CRM recusou a autenticação (token, assinatura ou horário do servidor). Confira os dados da integração morato-crm em Setup → Integrações.']
      : r.status === 409
        ? [`O CRM já tem "${nome}" como ${codigo === 'contato_e_cliente' ? 'cliente' : 'lead do próprio CRM'}. O lead não foi criado lá e a conversa segue no Maestro.`]
        : [`O CRM recusou a chamada (HTTP ${r.status}${codigo ? `, ${codigo}` : ''}) para "${nome}". Ela não será repetida.`]
  await notificar(sb, linha.workspace_id, {
    tipo: 'crm_rejeitou',
    chave: `${linha.id}:${linha.payload_hash.slice(0, 8)}`,
    assunto: 'O CRM recusou uma atualização do Maestro',
    titulo: 'O CRM recusou uma atualização',
    linhas,
    link: '/setup',
  }).catch(() => {})
}

/** Envia uma linha da fila e registra o resultado. Nunca lança. Devolve 'enviado', 'reenviar' ou 'rejeitado'. */
export async function enviarSincronizacao(sb: SB, cfg: ConfigCrm, linha: LinhaFila): Promise<'enviado' | 'reenviar' | 'rejeitado'> {
  const r = await chamarCrm(cfg, linha.funcao === 'lead' ? 'maestro-lead' : 'maestro-descadastro', linha.payload)
  const destino = classificar(r.status)
  const agora = new Date().toISOString()
  // Só atualiza se a linha ainda tem o conteúdo que foi enviado: uma mudança feita durante o envio continua na fila.
  const mesma = (q: any) => q.eq('id', linha.id).eq('payload_hash', linha.payload_hash)

  if (destino === 'ok') {
    await mesma(sb.from('crm_sincronizacao').update({ status: 'enviado', enviado_em: agora, erro: null, tentativas: linha.tentativas + 1, atualizado_em: agora }))
    if (linha.funcao === 'lead') {
      await sb
        .from('leads_qualificados')
        .update({ crm_webhook_enviado: true, crm_webhook_enviado_em: agora, ...(r.corpo?.lead_id ? { crm_lead_id: String(r.corpo.lead_id) } : {}) })
        .eq('prospect_id', linha.chave)
    }
    return 'enviado'
  }
  const tentativas = linha.tentativas + 1
  const erro = (r.status ? `HTTP ${r.status}${r.corpo?.erro ? ` ${r.corpo.erro}` : ''}` : (r.erro ?? 'sem resposta')).slice(0, 300)
  if (destino === 'reenviar' && tentativas < MAX_TENTATIVAS_CRM) {
    await mesma(sb.from('crm_sincronizacao').update({ status: 'erro', erro, tentativas, proxima_tentativa_em: new Date(Date.now() + esperaMinutos(tentativas) * 60e3).toISOString(), atualizado_em: agora }))
    return 'reenviar'
  }
  await mesma(sb.from('crm_sincronizacao').update({ status: 'rejeitado', erro, tentativas, atualizado_em: agora }))
  await avisarRejeicao(sb, linha, r.status ? r : { ...r, status: 503 })
  return 'rejeitado'
}

/** Entrega (ou atualiza) o lead no CRM. Só vale para quem já é lead qualificado. Devolve um texto curto com o que aconteceu. Nunca lança. */
export async function sincronizarLead(sb: SB, prospect_id: string, motivo?: Motivo, extra: ExtraLead = {}, imediato = true): Promise<string> {
  try {
    const { data: p } = await sb.from('prospects').select('id, workspace_id, fonte').eq('id', prospect_id).maybeSingle()
    if (!p) return 'prospect não encontrado'
    if (p.fonte === 'demo') return 'demo: nada é enviado ao CRM'
    const cfg = await configCrm(sb, p.workspace_id)
    if (!cfg) return 'sem CRM configurado'
    const corpo = await montarLead(sb, prospect_id, motivo, extra)
    if (!corpo) return 'ainda não é lead, ou sem contato'
    const linha = await enfileirar(sb, p.workspace_id, 'lead', prospect_id, corpo)
    if (!linha) return 'sem mudança desde o último envio'
    if (!imediato) return 'na fila'
    return `CRM: ${await enviarSincronizacao(sb, cfg, linha)}`
  } catch (e) {
    return `CRM: erro ${errMessage(e)}`
  }
}

/** Avisa o CRM que o prospect pediu para sair (todos os contatos dele). Vale mesmo que ele nunca tenha virado lead. Nunca lança. */
export async function avisarDescadastro(sb: SB, p: any, motivo: string): Promise<string> {
  try {
    if (p.fonte === 'demo') return 'demo: nada é enviado ao CRM'
    const cfg = await configCrm(sb, p.workspace_id)
    if (!cfg) return 'sem CRM configurado'
    const quando = new Date().toISOString()
    let enviados = 0
    for (const contato of contatosDoProspect(p)) {
      const linha = await enfileirar(sb, p.workspace_id, 'descadastro', `${contato.canal}:${contato.valor}`, { contato, motivo: mascarar(motivo).texto.slice(0, 500), quando })
      if (linha && (await enviarSincronizacao(sb, cfg, linha)) === 'enviado') enviados++
    }
    return `CRM: ${enviados} descadastro(s) enviado(s)`
  } catch (e) {
    return `CRM: erro ${errMessage(e)}`
  }
}

export interface RelatorioSaidaCrm {
  tentados: number
  enviados: number
  reenviar: number
  rejeitados: number
}

/** Reenvia o que ficou na fila (CRM fora do ar, erro de rede). Chamado a cada rodada do agent-loop. */
export async function drenarSaidaCrm(sb: SB, opcoes: { limite?: number; temTempo?: () => boolean } = {}): Promise<RelatorioSaidaCrm> {
  const rel: RelatorioSaidaCrm = { tentados: 0, enviados: 0, reenviar: 0, rejeitados: 0 }
  const temTempo = opcoes.temTempo ?? (() => true)
  const { data: fila } = await sb
    .from('crm_sincronizacao')
    .select('id, workspace_id, funcao, chave, payload, payload_hash, status, tentativas, proxima_tentativa_em')
    .in('status', ['pendente', 'erro'])
    .lte('proxima_tentativa_em', new Date().toISOString())
    .order('criado_em')
    .limit(opcoes.limite ?? 30)
  const configs = new Map<string, ConfigCrm | null>()
  for (const linha of fila ?? []) {
    if (!temTempo()) break
    // Reserva a linha por 10 minutos antes de enviar (outra rodada não repete na hora).
    const { data: reservada } = await sb
      .from('crm_sincronizacao')
      .update({ proxima_tentativa_em: new Date(Date.now() + 10 * 60e3).toISOString() })
      .eq('id', linha.id)
      .eq('proxima_tentativa_em', linha.proxima_tentativa_em)
      .select('id')
      .maybeSingle()
    if (!reservada) continue
    if (!configs.has(linha.workspace_id)) configs.set(linha.workspace_id, await configCrm(sb, linha.workspace_id))
    const cfg = configs.get(linha.workspace_id)
    if (!cfg) continue // integração desligada: a linha espera
    rel.tentados++
    const r = await enviarSincronizacao(sb, cfg, linha as LinhaFila)
    if (r === 'enviado') rel.enviados++
    else if (r === 'reenviar') rel.reenviar++
    else rel.rejeitados++
  }
  return rel
}

/** Leads entregues ao CRM que ficaram 7 dias sem escrever: avisa o CRM uma vez por silêncio. */
export async function avisarSemResposta(sb: SB, opcoes: { limite?: number; temTempo?: () => boolean } = {}): Promise<number> {
  const temTempo = opcoes.temTempo ?? (() => true)
  const corte = new Date(Date.now() - 7 * 24 * 3600e3).toISOString()
  const { data: leads } = await sb.from('leads_qualificados').select('prospect_id').eq('crm_webhook_enviado', true).is('crm_sem_resposta_em', null).limit(200)
  if (!leads?.length) return 0
  const { data: parados } = await sb
    .from('prospects')
    .select('id')
    .in('id', leads.map((l: any) => l.prospect_id))
    .in('status', ['qualificado', 'engajado'])
    .lt('ultima_interacao_em', corte)
    .limit(opcoes.limite ?? 20)
  let n = 0
  for (const p of parados ?? []) {
    if (!temTempo()) break
    await sincronizarLead(sb, p.id, 'sem_resposta', { linhas: ['O lead está há 7 dias sem responder.'] })
    await sb.from('leads_qualificados').update({ crm_sem_resposta_em: new Date().toISOString() }).eq('prospect_id', p.id)
    n++
  }
  return n
}

/** Botão "Testar" da integração: valida token, assinatura e formato no CRM sem gravar nada. */
export async function testarConexaoCrm(sb: SB, workspace_id: string): Promise<{ ok: boolean; detalhe: string }> {
  const cfg = await configCrm(sb, workspace_id)
  if (!cfg) return { ok: false, detalhe: 'Faltam o endereço do CRM, o token ou o segredo de assinatura.' }
  const r = await chamarCrm(cfg, 'maestro-lead', { id_externo: 'teste-de-conexao', nome: 'Teste de conexão', email: 'teste@exemplo.invalid', briefing: 'Teste de conexão do Maestro.' }, { teste: true })
  if (classificar(r.status) === 'ok' && r.corpo?.teste === true) return { ok: true, detalhe: 'Conexão confirmada: o CRM aceitou o token e a assinatura.' }
  if (r.status === 401) return { ok: false, detalhe: 'O CRM recusou a autenticação. Confira o token e o segredo de assinatura.' }
  if (r.status === 0) return { ok: false, detalhe: `Não foi possível falar com o CRM (${r.erro ?? 'sem resposta'}). Confira o endereço.` }
  return { ok: false, detalhe: `O CRM respondeu ${r.status}${r.corpo?.erro ? ` (${r.corpo.erro})` : ''}.` }
}
