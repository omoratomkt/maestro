// deno-lint-ignore-file no-explicit-any
// Envio por canal. Implementados: WhatsApp (Evolution API e Meta Cloud API) e Email (caixa própria por SMTP, ou Instantly).
// Instagram: só resposta a quem já escreveu (IGSID conhecido, janela de 24 h). LinkedIn: sem envio — veja os comentários.
import { caixaDe, type Fio, montarEmail } from './caixa.ts'
import { enviarPelaCaixa } from './caixa_rede.ts'
import { getCredentials } from './credentials.ts'
import { digits, type SB } from './util.ts'

export type Canal = 'whatsapp' | 'email' | 'linkedin' | 'instagram'

/** Canais que o agente pode propor hoje (têm envio implementado). */
export const SENDABLE: Canal[] = ['whatsapp', 'email', 'instagram']

interface ChannelContext {
  workspace_id: string
  /** campanhas.canais, ex.: ['whatsapp_evolution', 'email'] */
  campanhaCanais: string[]
}

/** Canais utilizáveis agora: na campanha, com integração ativa e envio implementado. */
export async function availableChannels(sb: SB, ctx: ChannelContext, opts: { igsidRecente?: boolean } = {}): Promise<Canal[]> {
  const { data } = await sb.from('integracoes').select('tipo').eq('workspace_id', ctx.workspace_id).eq('ativo', true)
  const active = new Set((data ?? []).map((r: { tipo: string }) => r.tipo))
  const inCampaign = (tipo: string) => ctx.campanhaCanais.includes(tipo) && active.has(tipo)
  const out: Canal[] = []
  if (inCampaign('whatsapp_evolution') || inCampaign('whatsapp_meta')) out.push('whatsapp')
  if (ctx.campanhaCanais.includes('email') && (active.has('email_caixa') || active.has('email_instantly'))) out.push('email')
  // Instagram só responde: exige mensagem recebida (IGSID) nas últimas 24 h.
  if (opts.igsidRecente && inCampaign('instagram_meta')) out.push('instagram')
  return out
}

export interface SendInput extends ChannelContext {
  canal: string
  texto: string
  prospect: {
    nome_empresa: string
    nome_contato: string | null
    whatsapp: string | null
    email: string | null
    website: string | null
    cargo: string | null
  }
  /** Última mensagem recebida por email (metadata: email_id/email_account do Instantly ou email_message_id da caixa própria), se houver. */
  ultimaRespostaEmail?: ({ email_id?: string; email_account?: string } & Fio) | null
  /** Último email que nós enviamos a este prospect (metadata), para o follow-up seguir no mesmo fio. */
  ultimoEnvioEmail?: Fio | null
  /** IGSID de quem escreveu por Instagram (metadata da última mensagem recebida). */
  igsid?: string | null
}

export interface SendResult {
  provider: string
  message_id?: string
  metadata: Record<string, unknown>
}

async function http(url: string, init: RequestInit, label: string): Promise<any> {
  const res = await fetch(url, init)
  const body = await res.text()
  if (!res.ok) throw new Error(`${label} respondeu ${res.status}: ${body.slice(0, 300)}`)
  try {
    return JSON.parse(body)
  } catch {
    return body
  }
}

export async function sendMessage(sb: SB, s: SendInput): Promise<SendResult> {
  switch (s.canal) {
    case 'whatsapp':
      return await sendWhatsapp(sb, s)
    case 'email':
      return await sendEmail(sb, s)
    case 'instagram':
      return await sendInstagram(sb, s)
    case 'linkedin':
      // Dripify: a Open API (jul/2026) ainda não envia mensagens. Expandi: envio acontece dentro das campanhas
      // da ferramenta; não há endpoint documentado para mensagem avulsa. Requer decisão de arquitetura.
      throw new Error('Envio por LinkedIn ainda não implementado: as ferramentas configuráveis não expõem envio avulso por API.')
    default:
      throw new Error(`Canal desconhecido: ${s.canal}`)
  }
}

async function sendWhatsapp(sb: SB, s: SendInput): Promise<SendResult> {
  const number = digits(s.prospect.whatsapp)
  if (!number) throw new Error('Prospect sem WhatsApp validado (rode o enriquecimento ou informe o número).')

  const { data } = await sb.from('integracoes').select('tipo').eq('workspace_id', s.workspace_id).eq('ativo', true)
  const active = new Set((data ?? []).map((r: { tipo: string }) => r.tipo))
  const useEvolution = s.campanhaCanais.includes('whatsapp_evolution') && active.has('whatsapp_evolution')
  const useMeta = s.campanhaCanais.includes('whatsapp_meta') && active.has('whatsapp_meta')

  if (useEvolution) {
    const c = await getCredentials(sb, s.workspace_id, 'whatsapp_evolution')
    const body = await http(
      `${c.base_url.replace(/\/$/, '')}/message/sendText/${encodeURIComponent(c.instance)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: c.api_key },
        body: JSON.stringify({ number, text: s.texto }),
      },
      'Evolution API',
    )
    return { provider: 'whatsapp_evolution', message_id: body?.key?.id, metadata: { remote_jid: body?.key?.remoteJid } }
  }

  if (useMeta) {
    const c = await getCredentials(sb, s.workspace_id, 'whatsapp_meta')
    const body = await http(
      `https://graph.facebook.com/v21.0/${c.phone_number_id}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.access_token}` },
        body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: number, type: 'text', text: { body: s.texto, preview_url: false } }),
      },
      'Meta Cloud API (fora da janela de 24h a Meta exige template aprovado)',
    )
    return { provider: 'whatsapp_meta', message_id: body?.messages?.[0]?.id, metadata: {} }
  }

  throw new Error('Nenhuma integração de WhatsApp ativa para esta campanha.')
}

/** Primeiro email: o agente escreve "Assunto: ..." na primeira linha. O assunto vai para a variável {{assunto}} da campanha e o corpo fica sem essa linha. */
export function separarAssunto(texto: string): { assunto: string | null; corpo: string } {
  const m = texto.match(/^\s*assunto\s*:\s*(.+?)\s*(?:\r?\n|$)/i)
  if (!m) return { assunto: null, corpo: texto.trim() }
  return { assunto: m[1].trim().slice(0, 200), corpo: texto.slice(m[0].length).trim() }
}

/** A caixa própria, quando ativa no workspace, tem preferência sobre o Instantly. */
export async function usaCaixaPropria(sb: SB, workspace_id: string): Promise<boolean> {
  const { data } = await sb.from('integracoes').select('tipo').eq('workspace_id', workspace_id).eq('tipo', 'email_caixa').eq('ativo', true)
  return Boolean(data?.length)
}

async function sendEmailCaixa(sb: SB, s: SendInput, para: string): Promise<SendResult> {
  const caixa = caixaDe(await getCredentials(sb, s.workspace_id, 'email_caixa'))
  const { assunto, corpo } = separarAssunto(s.texto)
  const m = montarEmail(caixa, {
    para,
    assunto,
    corpo,
    resposta: s.ultimaRespostaEmail?.email_message_id ? s.ultimaRespostaEmail : null,
    envioAnterior: s.ultimoEnvioEmail?.email_message_id ? s.ultimoEnvioEmail : null,
  })
  const { copia } = await enviarPelaCaixa(caixa, m)
  return { provider: 'email_caixa', message_id: m.messageId, metadata: { email_message_id: m.messageId, subject: m.subject, references: m.references, para: m.to, copia_enviados: copia } }
}

async function sendEmail(sb: SB, s: SendInput): Promise<SendResult> {
  const to = s.prospect.email
  if (!to) throw new Error('Prospect sem email.')
  if (await usaCaixaPropria(sb, s.workspace_id)) return await sendEmailCaixa(sb, s, to)
  const c = await getCredentials(sb, s.workspace_id, 'email_instantly')
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${c.api_key}` }

  // Resposta dentro de uma conversa existente: usa o id do email recebido (webhook reply_received).
  const last = s.ultimaRespostaEmail
  if (last?.email_id) {
    const subject = last.subject ? (/^re:/i.test(last.subject) ? last.subject : `Re: ${last.subject}`) : 'Re:'
    const body = await http(
      'https://api.instantly.ai/api/v2/emails/reply',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          reply_to_uuid: last.email_id,
          eaccount: last.email_account ?? c.eaccount,
          subject,
          body: { text: s.texto },
        }),
      },
      'Instantly (reply)',
    )
    return { provider: 'email_instantly', message_id: body?.message_id ?? body?.id, metadata: { via: 'reply', instantly_email_id: body?.id } }
  }

  // Primeiro contato: o Instantly só envia a partir de uma campanha. Criamos o lead com a mensagem em
  // `personalization`; o template da campanha no Instantly deve usar {{personalization}} como corpo.
  const [first, ...rest] = (s.prospect.nome_contato ?? '').trim().split(/\s+/)
  const { assunto, corpo } = separarAssunto(s.texto)
  const body = await http(
    'https://api.instantly.ai/api/v2/leads',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        campaign: c.campaign_id,
        email: to,
        first_name: first || undefined,
        last_name: rest.join(' ') || undefined,
        company_name: s.prospect.nome_empresa,
        website: s.prospect.website ?? undefined,
        job_title: s.prospect.cargo ?? undefined,
        personalization: corpo,
        custom_variables: assunto ? { assunto } : undefined,
        skip_if_in_workspace: true,
      }),
    },
    'Instantly (lead)',
  )
  return { provider: 'email_instantly', metadata: { via: 'campaign', instantly_lead_id: body?.id, nota: 'envio agendado pelo Instantly conforme a campanha' } }
}

/**
 * Instagram DM (Meta): só é possível responder a quem escreveu primeiro, dentro de 24 h, usando o IGSID do remetente.
 * Não existe envio de primeira mensagem por esta API.
 */
async function sendInstagram(sb: SB, s: SendInput): Promise<SendResult> {
  if (!s.igsid) throw new Error('Instagram só permite responder a quem já enviou mensagem (IGSID desconhecido).')
  const c = await getCredentials(sb, s.workspace_id, 'instagram_meta')
  const body = await http(
    `https://graph.facebook.com/v21.0/${c.instagram_account_id}/messages`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.access_token}` },
      body: JSON.stringify({ recipient: { id: s.igsid }, message: { text: s.texto } }),
    },
    'Instagram (Meta) — fora da janela de 24 h a mensagem é recusada',
  )
  return { provider: 'instagram_meta', message_id: body?.message_id, metadata: { recipient_id: body?.recipient_id } }
}
