// deno-lint-ignore-file no-explicit-any
// Relay da Evolution para o CRM. O número de WhatsApp é um só e é do Maestro: o webhook da Evolution chega aqui primeiro.
//   · Conversa do Maestro (prospect com pelo menos uma mensagem nossa enviada, que não esteja "convertido"; "perdido" e "descartado" continuam do Maestro):
//     o Maestro trata. Entrega e mensagens enviadas pelo próprio número, desses contatos, são ignoradas.
//   · Qualquer outro evento (cliente, lead do CRM, prospect antigo da Iara, número desconhecido, grupos, status de entrega de mensagens do CRM,
//     conexão): o corpo bruto vai ao CRM, sem alteração. O Maestro só olha o número para decidir o destino e não guarda o conteúdo depois da entrega.
// Só funciona com a integração `morato_crm` ativa e o endereço da webhook da Iara preenchido: sem isso, nada muda no comportamento de hoje.
import { getCredentials } from './credentials.ts'
import { telefoneCanonico } from './telefone.ts'
import type { SB } from './util.ts'

/** Falha ao repassar ao CRM: o evento volta para a fila e é tentado por muito mais tempo que o processamento normal. */
export class FalhaRelay extends Error {}

const TIMEOUT_MS = 10_000

/** Endereço da webhook da Iara (já com o token do CRM), ou null se o relay não está configurado. Fica cifrado e nunca vai para log. */
export async function urlDoRelay(sb: SB, workspace_id: string): Promise<string | null> {
  try {
    const url = (await getCredentials(sb, workspace_id, 'morato_crm')).iara_url_secret?.trim()
    return url && /^https:\/\//i.test(url) ? url : null
  } catch {
    return null
  }
}

/** Há conversa do Maestro com este número? */
export async function emConversaComOMaestro(sb: SB, workspace_id: string, canonico: string): Promise<boolean> {
  const { data: ps } = await sb.from('prospects').select('id, status').eq('workspace_id', workspace_id).eq('whatsapp_normalizado', canonico)
  const ativos = (ps ?? []).filter((p: any) => p.status !== 'convertido').map((p: any) => p.id)
  if (!ativos.length) return false
  const { data: enviadas } = await sb.from('prospect_interacoes').select('id').in('prospect_id', ativos).eq('direcao', 'out').limit(1)
  return Boolean(enviadas?.length)
}

type Dono = 'maestro' | 'crm'

async function donoDoItem(sb: SB, workspace_id: string, evento: string, d: any): Promise<Dono> {
  if (evento === 'messages.upsert') {
    const jid: string = d?.key?.remoteJid ?? ''
    if (!jid.endsWith('@s.whatsapp.net')) return 'crm' // grupos e identificadores que não são telefone
    const canonico = telefoneCanonico(jid)
    return canonico && (await emConversaComOMaestro(sb, workspace_id, canonico)) ? 'maestro' : 'crm'
  }
  if (evento === 'messages.update') {
    const idMensagem = d?.keyId ?? d?.key?.id
    if (idMensagem) {
      const { data } = await sb.from('prospect_interacoes').select('id, prospects!inner(workspace_id)').eq('metadata->>message_id', String(idMensagem)).eq('prospects.workspace_id', workspace_id).limit(1)
      if (data?.length) return 'maestro'
    }
    const canonico = telefoneCanonico(d?.remoteJid ?? d?.key?.remoteJid)
    return canonico && (await emConversaComOMaestro(sb, workspace_id, canonico)) ? 'maestro' : 'crm'
  }
  return 'crm' // conexão, QR code, presença, contatos...: o Maestro não usa
}

/**
 * De quem é este evento da Evolution? 'misto' é um evento com vários itens de donos diferentes (raro): o Maestro trata os dele
 * e o resto não é repassado, para o CRM nunca receber conversa de prospect que ainda não é lead dele.
 */
export async function destinoDoEvento(sb: SB, workspace_id: string, body: any): Promise<'maestro' | 'crm' | 'misto'> {
  const evento = String(body?.event ?? '').toLowerCase().replace('_', '.')
  const itens = (Array.isArray(body?.data) ? body.data : [body?.data]).filter(Boolean)
  if (!itens.length) return 'crm'
  const donos = new Set<Dono>()
  for (const d of itens) donos.add(await donoDoItem(sb, workspace_id, evento, d))
  return donos.size === 2 ? 'misto' : [...donos][0]
}

/** Entrega o corpo bruto da Evolution ao CRM, sem alterar. Qualquer falha lança FalhaRelay (o evento será tentado de novo). */
export async function repassarAoCrm(url: string, corpoBruto: string): Promise<string> {
  let res: Response
  try {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Maestro-Relay': '1' }, body: corpoBruto, signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch {
    throw new FalhaRelay('Sem resposta do CRM ao repassar o evento')
  }
  await res.body?.cancel()
  if (res.status < 200 || res.status >= 300) throw new FalhaRelay(`O CRM respondeu ${res.status} ao repassar o evento`)
  return 'repassado_ao_crm'
}
