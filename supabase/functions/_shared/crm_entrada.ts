// deno-lint-ignore-file no-explicit-any
// Avisos que o CRM manda ao Maestro (endpoint webhook-crm). Contrato fechado com o CRM em 03/11/2026:
//   fechado        lead virou cliente: o Maestro sai (prospect "convertido"); mensagens futuras do número vão para o CRM (relay)
//   perdido        sem abordagem ativa (nem follow-up nem nova campanha), mas o Maestro responde se o lead escrever
//   reaberto       só de "perdido": volta a ser tratado como ativo
//   descadastrado  o contato pediu para sair no CRM: entra na lista de supressão (e não é devolvido ao CRM)
//   teste          botão "Testar" do CRM
// Tudo idempotente: o CRM reenvia até receber 2xx, então o mesmo aviso duas vezes não pode causar problema.
import { upsertEstado } from './agent.ts'
import { getCredentials } from './credentials.ts'
import { hmacHex } from './hmac.ts'
import { suprimir, type Contato as ContatoSupressao } from './suppression.ts'
import { telefoneCanonico } from './telefone.ts'
import { nextBusinessSlot, timingSafeEqual, type SB } from './util.ts'

export const TIPOS_AVISO = ['fechado', 'perdido', 'reaberto', 'descadastrado', 'teste'] as const
export type TipoAviso = (typeof TIPOS_AVISO)[number]
export const JANELA_ASSINATURA_S = 300
export const LIMITE_CORPO_BYTES = 64 * 1024

export interface AvisoCrm {
  tipo: TipoAviso
  id_externo?: string
  contato?: { canal?: string; valor?: string }
  telefone?: string
  quando?: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Assinatura do CRM: HMAC-SHA256 hex de "<timestamp>.<corpo bruto>", com horário dentro de 5 minutos. */
export async function assinaturaValida(segredo: string | undefined, timestamp: string | null, assinatura: string | null, raw: string, agoraSegundos = Math.floor(Date.now() / 1000)): Promise<boolean> {
  const ts = Number(timestamp)
  if (!segredo || !assinatura || !timestamp || !Number.isFinite(ts)) return false
  if (Math.abs(agoraSegundos - ts) > JANELA_ASSINATURA_S) return false
  return timingSafeEqual(assinatura.trim().toLowerCase(), await hmacHex(segredo, `${timestamp}.${raw}`))
}

/** Segredo da direção CRM → Maestro (signing_secret_in da integração morato_crm do workspace). */
export async function segredoDeEntrada(sb: SB, workspace_id: string): Promise<string | undefined> {
  try {
    return (await getCredentials(sb, workspace_id, 'morato_crm')).signing_secret_in?.trim() || undefined
  } catch {
    return undefined
  }
}

const escapar = (v: string) => v.replace(/[\\%_]/g, '\\$&')

async function porContato(sb: SB, workspace_id: string, canal: string, valor: string): Promise<any | null> {
  let q = sb.from('prospects').select('*').eq('workspace_id', workspace_id)
  if (canal === 'whatsapp') {
    const canonico = telefoneCanonico(valor)
    if (!canonico) return null
    q = q.eq('whatsapp_normalizado', canonico)
  } else if (canal === 'email') q = q.ilike('email', escapar(valor.trim()))
  else if (canal === 'instagram') q = q.ilike('instagram_handle', escapar(valor.trim().replace(/^@/, '')))
  else if (canal === 'linkedin') {
    const slug = valor.replace(/\/+$/, '').split('/').pop() ?? ''
    if (!slug) return null
    q = q.ilike('linkedin_url', `%${escapar(slug)}%`)
  } else return null
  const { data } = await q.order('ultima_interacao_em', { ascending: false, nullsFirst: false }).limit(1)
  return data?.[0] ?? null
}

/** O prospect do aviso: pelo id_externo (o prospects.id que o Maestro mandou) ou, se faltar, por um contato. */
export async function localizarProspect(sb: SB, workspace_id: string, a: AvisoCrm): Promise<any | null> {
  if (a.id_externo && UUID.test(a.id_externo)) {
    const { data } = await sb.from('prospects').select('*').eq('workspace_id', workspace_id).eq('id', a.id_externo).maybeSingle()
    if (data) return data
  }
  if (a.contato?.canal && a.contato.valor) return await porContato(sb, workspace_id, a.contato.canal, a.contato.valor)
  if (a.telefone) return await porContato(sb, workspace_id, 'whatsapp', a.telefone)
  return null
}

async function cancelarAcoesAbertas(sb: SB, prospect_id: string) {
  await sb.from('fila_acoes').update({ status: 'cancelada' }).eq('prospect_id', prospect_id).in('status', ['pendente', 'aprovada'])
}

const paraSupressao = (canal: string, valor: string): ContatoSupressao =>
  canal === 'whatsapp' ? { whatsapp: valor } : canal === 'email' ? { email: valor } : canal === 'instagram' ? { instagram_handle: valor } : canal === 'linkedin' ? { linkedin_url: valor } : {}

/** Aplica o aviso. Devolve um texto curto com o que foi feito (ou por que foi ignorado). Lança só em erro de banco. */
export async function aplicarAviso(sb: SB, workspace_id: string, a: AvisoCrm): Promise<string> {
  if (a.tipo === 'teste') return 'teste'
  const agora = new Date().toISOString()
  const p = await localizarProspect(sb, workspace_id, a)

  if (a.tipo === 'descadastrado') {
    // Nunca devolve o descadastro ao CRM: grava direto na lista de supressão, sem passar pela fila de saída.
    if (p) await suprimir(sb, workspace_id, p, 'Descadastrado no CRM', 'importacao')
    if (a.contato?.canal && a.contato.valor) await suprimir(sb, workspace_id, paraSupressao(a.contato.canal, a.contato.valor), 'Descadastrado no CRM', 'importacao')
    if (!p) return 'contato suprimido (nenhum prospect com este contato)'
    await sb.from('prospects').update({ status: 'descartado', atualizado_em: agora }).eq('id', p.id)
    await cancelarAcoesAbertas(sb, p.id)
    await upsertEstado(sb, p.id, { aguardando: 'nenhum', proxima_acao_em: null, contexto_resumo: 'Descadastrado no CRM: está na lista de supressão.' })
    return 'descadastrado'
  }

  if (!p) return 'ignorado: lead não encontrado'

  if (a.tipo === 'fechado') {
    if (p.status === 'convertido') return 'já estava fechado'
    await sb.from('prospects').update({ status: 'convertido', atualizado_em: agora }).eq('id', p.id)
    await cancelarAcoesAbertas(sb, p.id)
    await upsertEstado(sb, p.id, { aguardando: 'nenhum', proxima_acao_em: null, contexto_resumo: 'Fechado no CRM: o atendimento passou para a equipe, pelo CRM.' })
    return 'fechado'
  }

  if (a.tipo === 'perdido') {
    if (p.status === 'perdido') return 'já estava perdido'
    await sb.from('prospects').update({ status: 'perdido', atualizado_em: agora }).eq('id', p.id)
    await cancelarAcoesAbertas(sb, p.id)
    await upsertEstado(sb, p.id, { aguardando: 'nenhum', proxima_acao_em: null, contexto_resumo: 'Perdido no CRM: sem abordagem ativa. A IA responde se o lead escrever.' })
    return 'perdido'
  }

  // reaberto: só de "perdido"
  if (p.status !== 'perdido') return 'ignorado: o lead não estava perdido'
  const { data: lead } = await sb.from('leads_qualificados').select('id').eq('prospect_id', p.id).maybeSingle()
  await sb.from('prospects').update({ status: lead ? 'qualificado' : 'engajado', atualizado_em: agora }).eq('id', p.id)
  await upsertEstado(sb, p.id, { aguardando: 'tempo', proxima_acao_em: nextBusinessSlot(24).toISOString(), contexto_resumo: 'Reaberto no CRM: o agente volta a tratar o lead.' })
  return 'reaberto'
}
