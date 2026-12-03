// deno-lint-ignore-file no-explicit-any
// Tratamento comum de mensagens recebidas (usado pelos 4 webhooks).
import { PROMPT_TRIAGEM } from './papeis.ts'
import { askClaude } from './anthropic.ts'
import { proposeNextAction, upsertEstado } from './agent.ts'
import { generateBriefing } from './briefing.ts'
import { avisarDescadastro, sincronizarLead } from './crm.ts'
import { ehMensagemNaoTextual, motivoDeEscalada } from './escalada.ts'
import { ehOptOut } from './optout.ts'
import { qualifyProspect } from './qualify.ts'
import { notificar } from './notify.ts'
import { suprimir } from './suppression.ts'
import { telefoneCanonico } from './telefone.ts'
import { errMessage, timingSafeEqual, type SB } from './util.ts'
import { decifrarConfig } from './crypto.ts'

export interface InboundMessage {
  workspace_id: string
  canal: 'whatsapp' | 'email' | 'linkedin' | 'instagram'
  /** Como identificar o prospect: use o campo do canal. */
  quem: { whatsapp?: string; email?: string; linkedin_url?: string; instagram_handle?: string }
  texto: string
  tipo?: 'text' | 'audio' | 'image' | 'document'
  /** id da mensagem no provedor (idempotência) e demais metadados. */
  message_id?: string
  metadata?: Record<string, unknown>
  /** Só o reprocessamento (eventos.ts): retoma a mensagem que foi gravada mas não chegou a ser tratada, em vez de descartá-la como repetida. */
  retomar?: boolean
}

export interface InboundResult {
  encontrado: boolean
  duplicada?: boolean
  triagem?: string
  qualificado?: boolean
  proximo?: string
  erro?: string
  /** A mensagem NÃO foi gravada: quem chamou deve tentar de novo mais tarde. */
  retentar?: boolean
}

type Intencao = 'interesse' | 'duvida' | 'objecao' | 'recusa' | 'opt_out' | 'pedido_humano' | 'agendamento' | 'resposta_automatica' | 'fora_de_contexto'

const triageSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['intencao', 'resumo'],
  properties: {
    intencao: { type: 'string', enum: ['interesse', 'duvida', 'objecao', 'recusa', 'opt_out', 'pedido_humano', 'agendamento', 'resposta_automatica', 'fora_de_contexto'] },
    resumo: { type: 'string' },
  },
}

async function findProspect(sb: SB, m: InboundMessage): Promise<any | null> {
  let q = sb.from('prospects').select('*').eq('workspace_id', m.workspace_id)
  if (m.quem.whatsapp) {
    // Número completo normalizado (55 + DDD + 9º dígito), com e sem o 9 e com e sem DDI chegam ao mesmo valor. Nunca só o final do número:
    // o mesmo final em outra cidade é outra pessoa. A coluna é mantida por gatilho a partir de prospects.whatsapp (migration 025).
    const canonico = telefoneCanonico(m.quem.whatsapp)
    if (!canonico) return null
    q = q.eq('whatsapp_normalizado', canonico)
  } else if (m.quem.email) q = q.ilike('email', m.quem.email.trim())
  else if (m.quem.linkedin_url) {
    const slug = m.quem.linkedin_url.replace(/\/+$/, '').split('/').pop() ?? ''
    if (!slug) return null
    q = q.ilike('linkedin_url', `%${slug}%`)
  } else if (m.quem.instagram_handle) q = q.ilike('instagram_handle', m.quem.instagram_handle.replace(/^@/, ''))
  else return null
  const { data } = await q.order('ultima_interacao_em', { ascending: false, nullsFirst: false }).limit(1)
  return data?.[0] ?? null
}

/** Pediu para parar: entra na lista de supressão do workspace e nada mais é proposto nem enviado para esta pessoa. */
async function aplicarOptOut(sb: SB, p: any) {
  await suprimir(sb, p.workspace_id, p, 'Pediu para não receber mais mensagens', 'resposta')
  await sb.from('prospects').update({ status: 'descartado', atualizado_em: new Date().toISOString() }).eq('id', p.id)
  await sb.from('fila_acoes').update({ status: 'cancelada' }).eq('prospect_id', p.id).in('status', ['pendente', 'aprovada'])
  await upsertEstado(sb, p.id, { aguardando: 'nenhum', proxima_acao_em: null, contexto_resumo: 'Pediu para não ser contatado: está na lista de supressão.' })
  // O CRM também precisa saber (fila com reenvio; nunca derruba o tratamento do pedido).
  await avisarDescadastro(sb, p, 'Pediu para não receber mais mensagens')
}

/** Uma pessoa precisa assumir: a IA para neste lead até alguém devolvê-lo na Caixa de Entrada, e o CRM (se já é lead) fica sabendo. */
async function passarParaPessoa(sb: SB, p: any, motivo: string, mensagem: string) {
  await upsertEstado(sb, p.id, { aguardando: 'nenhum', proxima_acao_em: null, pausa_humano: true, pausa_humano_em: new Date().toISOString(), contexto_resumo: motivo })
  await sincronizarLead(sb, p.id, 'escalada', { linhas: [`Passou para uma pessoa: ${motivo}`, ...(mensagem.trim() ? [`Mensagem do lead: "${mensagem.slice(0, 300)}"`] : [])] })
}

/** Lead já entregue ao CRM: objeção nova ou lead perdido que voltou a escrever atualizam o briefing lá. Nunca derruba o tratamento da mensagem. */
async function atualizarCrmPelaMensagem(sb: SB, p: any, intencao: Intencao, mensagem: string) {
  try {
    const perdido = p.status === 'perdido'
    if (!perdido && intencao !== 'objecao') return
    const { data: lead } = await sb.from('leads_qualificados').select('id').eq('prospect_id', p.id).maybeSingle()
    if (!lead) return
    if (perdido) await generateBriefing(sb, p.id, { motivo: 'escalada', linhas: ['Lead marcado como perdido no CRM voltou a escrever.', `Mensagem do lead: "${mensagem.slice(0, 300)}"`] })
    else await generateBriefing(sb, p.id, { motivo: 'objecao' })
  } catch (e) {
    console.error('atualizarCrmPelaMensagem', errMessage(e))
  }
}

/** Registra a mensagem, triagem (Haiku), qualificação e proposta do agente — tudo em tempo real. */
export async function handleInbound(sb: SB, m: InboundMessage): Promise<InboundResult> {
  const p = await findProspect(sb, m)
  if (!p) return { encontrado: false }

  let row: { id: string } | null = null
  if (m.message_id) {
    const { data: dup } = await sb.from('prospect_interacoes').select('id, metadata').eq('prospect_id', p.id).eq('metadata->>message_id', m.message_id).limit(1)
    if (dup?.length) {
      // Reenvio do provedor: já tratada. Só o reprocessamento retoma, e só se o tratamento anterior parou antes de registrar a triagem
      // (descadastro, escalada e triagem sempre gravam `triagem` na mensagem; sem isso o tratamento não terminou).
      if (!m.retomar || dup[0].metadata?.triagem) return { encontrado: true, duplicada: true }
      row = { id: dup[0].id }
    }
  }

  const agora = new Date().toISOString()
  if (!row) {
    const { data, error } = await sb
      .from('prospect_interacoes')
      .insert({
        prospect_id: p.id,
        canal: m.canal,
        direcao: 'in',
        conteudo: m.texto,
        tipo: m.tipo ?? 'text',
        metadata: { ...(m.metadata ?? {}), message_id: m.message_id },
        enviado_em: agora,
      })
      .select('id')
      .single()
    if (error || !data) return { encontrado: true, erro: error?.message ?? 'sem retorno ao gravar a mensagem', retentar: true }
    row = data
  }

  // Quem respondeu volta a ser prioridade; descartado/convertido ficam como estão.
  const reabre = !['descartado', 'convertido', 'perdido', 'qualificado', 'agendado'].includes(p.status)
  await sb
    .from('prospects')
    .update({ ultima_interacao_em: agora, canal_principal: m.canal, atualizado_em: agora, ...(reabre ? { status: 'engajado' } : {}) })
    .eq('id', p.id)
  // Ações abertas ficaram desatualizadas com a nova mensagem: cancela para o agente repropor.
  await sb.from('fila_acoes').update({ status: 'cancelada' }).eq('prospect_id', p.id).eq('status', 'pendente')
  await upsertEstado(sb, p.id, { aguardando: 'nenhum', proxima_acao_em: null })
  await sb.from('leads_qualificados').update({ crm_sem_resposta_em: null }).eq('prospect_id', p.id) // voltou a escrever: um novo silêncio será avisado de novo

  const result: InboundResult = { encontrado: true }

  // LGPD: o pedido para parar é reconhecido por código ANTES de qualquer chamada ao modelo. Se a triagem falhar,
  // o teto de IA estourar ou o modelo errar, o pedido não pode se perder. A triagem abaixo é a segunda barreira.
  if (ehOptOut(m.texto)) {
    await aplicarOptOut(sb, p)
    await sb.from('prospect_interacoes').update({ metadata: { ...(m.metadata ?? {}), message_id: m.message_id, triagem: { intencao: 'opt_out', resumo: 'reconhecido por palavra-chave' } } }).eq('id', row.id)
    result.triagem = 'opt_out'
    result.proximo = 'suprimido'
    return result
  }

  // Uma pessoa assumiu a conversa: a IA não responde, só avisa quem está atendendo. (Pedido de saída, acima, vale sempre.)
  const { data: estadoAtual } = await sb.from('prospect_estado').select('pausa_humano').eq('prospect_id', p.id).maybeSingle()
  if (estadoAtual?.pausa_humano) {
    await sb.from('prospect_interacoes').update({ metadata: { ...(m.metadata ?? {}), message_id: m.message_id, triagem: { intencao: 'pessoa_assumiu', resumo: 'conversa assumida por uma pessoa: a IA não responde' } } }).eq('id', row.id)
    result.triagem = 'pessoa_assumiu'
    result.proximo = 'aguardando humano (pessoa assumiu)'
    if (p.fonte !== 'demo') {
      await notificar(sb, p.workspace_id, {
        tipo: 'aguarda_humano',
        chave: row.id,
        assunto: `${p.nome_empresa} respondeu`,
        titulo: `${p.nome_empresa} escreveu e a conversa está com você`,
        linhas: [m.texto.trim() ? `Mensagem: "${m.texto.slice(0, 300)}"` : 'Abra a conversa para ver o conteúdo.', 'A IA está pausada neste lead até você devolvê-lo.'],
        link: '/inbox',
      }).catch(() => {})
    }
    return result
  }

  // Escalada por código, também antes do modelo: mensagem que a IA não entende (áudio, imagem, documento) ou assunto que ela
  // não trata (jurídico, reclamação, pedido de uma pessoa). A IA para, o contato fica aguardando humano e o operador é avisado.
  const motivo = ehMensagemNaoTextual(m.tipo) ? 'mensagem em áudio, imagem ou documento (a IA não lê)' : motivoDeEscalada(m.texto)
  if (motivo) {
    await passarParaPessoa(sb, p, `Escalado para humano: ${motivo}`, m.texto)
    await sb.from('prospect_interacoes').update({ metadata: { ...(m.metadata ?? {}), message_id: m.message_id, triagem: { intencao: 'pedido_humano', resumo: motivo } } }).eq('id', row.id)
    result.triagem = 'pedido_humano'
    result.proximo = 'aguardando humano'
    if (p.fonte !== 'demo') {
      await notificar(sb, p.workspace_id, {
        tipo: 'aguarda_humano',
        chave: row.id,
        assunto: `${p.nome_empresa} precisa de você`,
        titulo: `${p.nome_empresa} escreveu e o agente não responde`,
        linhas: [`Motivo: ${motivo}`, m.texto.trim() ? `Mensagem: "${m.texto.slice(0, 300)}"` : 'Abra a conversa para ver o conteúdo.'],
        link: '/inbox',
      }).catch(() => {})
    }
    return result
  }

  try {
    // 1) Triagem barata (Haiku)
    const t = await askClaude<{ intencao: Intencao; resumo: string }>(sb, {
      workspace_id: p.workspace_id,
      prospect_id: p.id,
      origem: 'triage',
      tier: 'haiku',
      system: PROMPT_TRIAGEM,
      user: JSON.stringify({ mensagem: m.texto, canal: m.canal }),
      schema: triageSchema,
      maxTokens: 300,
    })
    result.triagem = t.intencao
    await sb.from('prospect_interacoes').update({ metadata: { ...(m.metadata ?? {}), message_id: m.message_id, triagem: t } }).eq('id', row.id)

    if (t.intencao === 'opt_out') {
      await aplicarOptOut(sb, p)
      result.proximo = 'suprimido'
      return result
    }

    if (t.intencao === 'resposta_automatica') {
      // Auto-reply não é resposta humana: volta a esperar sem acionar o agente.
      await upsertEstado(sb, p.id, { aguardando: 'resposta', proxima_acao_em: new Date(Date.now() + 48 * 3600e3).toISOString() })
      result.proximo = 'ignorada (resposta automática)'
      return result
    }

    // 2) Qualificação (só faz sentido se houver resposta de verdade)
    if (t.intencao !== 'recusa') {
      const q = await qualifyProspect(sb, p.id)
      result.qualificado = q.qualificado
    }

    await atualizarCrmPelaMensagem(sb, p, t.intencao, m.texto)

    // 3) Próximo passo
    if (t.intencao === 'pedido_humano') {
      await passarParaPessoa(sb, p, `Pediu atendimento humano: ${t.resumo}`, m.texto)
      result.proximo = 'aguardando humano'
      if (p.fonte !== 'demo') {
        await notificar(sb, p.workspace_id, {
          tipo: 'aguarda_humano',
          chave: row.id,
          assunto: `${p.nome_empresa} pediu para falar com uma pessoa`,
          titulo: `${p.nome_empresa} pediu atendimento humano`,
          linhas: [`Mensagem: "${m.texto.slice(0, 300)}"`, 'O agente não responde esse tipo de pedido. Responda você mesmo.'],
          link: '/inbox',
        })
      }
    } else {
      const o = await proposeNextAction(sb, p.id)
      result.proximo = o.resultado
    }
  } catch (e) {
    // A mensagem já está salva; o agent-loop retoma este prospect na próxima rodada.
    result.erro = errMessage(e)
    await upsertEstado(sb, p.id, { aguardando: 'nenhum', proxima_acao_em: new Date().toISOString() })
  }
  return result
}

/** Valida ?ws=<workspace>&token=<segredo> contra o `webhook_secret` da integração. */
export async function authWebhook(sb: SB, url: URL, tipo: string): Promise<{ workspace_id: string; config: Record<string, string> } | null> {
  const ws = url.searchParams.get('ws')
  const token = url.searchParams.get('token')
  if (!ws || !token) return null
  const { data } = await sb.from('integracoes').select('config, ativo').eq('workspace_id', ws).eq('tipo', tipo).maybeSingle()
  if (!data?.ativo) return null
  const config = await decifrarConfig(data.config as Record<string, string>)
  if (!config.webhook_secret || !timingSafeEqual(token, config.webhook_secret)) return null
  return { workspace_id: ws, config }
}
