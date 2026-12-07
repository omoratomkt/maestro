// Email pela caixa própria (SMTP para enviar, IMAP para ler). Aqui ficam só as regras, sem rede; a conexão está em caixa_rede.ts.
import { ehOptOut } from './optout.ts'

export const PADRAO_CAIXA = { smtp_host: 'smtp.titan.email', smtp_port: 465, imap_host: 'imap.titan.email', imap_port: 993 }
/** Caixa nova: começa baixo e o operador sobe o limite na própria integração, semana a semana. */
export const LIMITE_PADRAO_CAIXA = 5
/** Tempo mínimo entre dois emails que saem da caixa, mesmo que várias ações sejam aprovadas de uma vez. */
export const INTERVALO_MINIMO_MIN = 10
/** Vai no rodapé de quem ainda não respondeu. "sair" é reconhecido pelo descadastro (optout.ts). */
export const LINHA_SAIDA = 'Se preferir não receber outro email meu, é só responder "sair".'

export interface Caixa {
  email: string
  senha: string
  nome: string
  assinatura: string
  /** Assinatura com formatação (logo, cores, links). Quando existe, o email sai também em HTML; a de texto fica para quem não exibe HTML. */
  assinaturaHtml: string
  smtp_host: string
  smtp_port: number
  imap_host: string
  imap_port: number
}

export function caixaDe(c: Record<string, string>): Caixa {
  const email = (c.email ?? '').trim().toLowerCase()
  if (!email.includes('@') || !c.senha) throw new Error('Caixa de email incompleta: informe o endereço e a senha em Setup → Integrações.')
  return {
    email,
    senha: c.senha,
    nome: (c.nome_remetente ?? '').trim(),
    assinatura: (c.assinatura ?? '').trim(),
    assinaturaHtml: (c.assinatura_html ?? '').trim(),
    smtp_host: c.smtp_host?.trim() || PADRAO_CAIXA.smtp_host,
    smtp_port: Number(c.smtp_port) || PADRAO_CAIXA.smtp_port,
    imap_host: c.imap_host?.trim() || PADRAO_CAIXA.imap_host,
    imap_port: Number(c.imap_port) || PADRAO_CAIXA.imap_port,
  }
}

/** Dados da última mensagem de email da conversa (metadata da interação), para responder no mesmo fio. */
export interface Fio {
  email_message_id?: string
  subject?: string
  references?: string
  /** Endereço de onde veio a resposta (pode não ser o do cadastro do prospect). */
  from?: string
}

export interface Mensagem {
  from: { name: string; address: string }
  to: string
  subject: string
  text: string
  html?: string
  messageId: string
  inReplyTo?: string
  references?: string
  headers: Record<string, string>
}

const comRe = (s: string) => (/^re:/i.test(s) ? s : `Re: ${s}`)

const escapar = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** O corpo é sempre texto (escrito pelo agente ou pelo operador); só a assinatura, que vem da configuração, entra como HTML. */
function emHtml(corpo: string, assinaturaHtml: string, linhaSaida: string): string {
  const texto = escapar(corpo).replace(/\r?\n/g, '<br>')
  const saida = linhaSaida ? `<div style="margin-top:16px;font-size:12px;color:#777777;">${escapar(linhaSaida)}</div>` : ''
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;">${texto}</div><div style="margin-top:20px;">${assinaturaHtml}</div>${saida}`
}

export function montarEmail(
  caixa: Caixa,
  m: { para: string; assunto: string | null; corpo: string; resposta?: Fio | null; envioAnterior?: Fio | null; id?: string },
): Mensagem {
  const fio = m.resposta ?? m.envioAnterior ?? null
  const subject = fio?.subject ? comRe(fio.subject) : m.assunto
  if (!subject) throw new Error('O primeiro email precisa de assunto: a primeira linha da mensagem deve ser "Assunto: ...". Edite a mensagem e aprove de novo.')
  const partes = [m.corpo.trim()]
  if (caixa.assinatura) partes.push(caixa.assinatura)
  // Quem já respondeu está numa conversa; quem nunca respondeu recebe a porta de saída em todo email.
  if (!m.resposta) partes.push(LINHA_SAIDA)
  const dominio = caixa.email.split('@')[1]
  const references = [fio?.references, fio?.email_message_id].filter(Boolean).join(' ').trim()
  return {
    from: { name: caixa.nome || caixa.email, address: caixa.email },
    to: (m.resposta?.from || m.para).trim(),
    subject,
    text: partes.join('\n\n'),
    ...(caixa.assinaturaHtml ? { html: emHtml(m.corpo.trim(), caixa.assinaturaHtml, m.resposta ? '' : LINHA_SAIDA) } : {}),
    messageId: `<${m.id ?? crypto.randomUUID()}@${dominio}>`,
    ...(fio?.email_message_id ? { inReplyTo: fio.email_message_id, references } : {}),
    headers: m.resposta ? {} : { 'List-Unsubscribe': `<mailto:${caixa.email}?subject=sair>` },
  }
}

const INICIO_DA_CITACAO = [
  /^\s*-{2,}\s*(mensagem original|original message|mensagem encaminhada|forwarded message)/i,
  /^\s*_{10,}\s*$/,
  /^\s*(em|on)\s.{0,200}(escreveu|wrote)\s*:\s*$/i,
]

// Assinaturas que o aplicativo de email acrescenta sozinho. Só a linha inteira: frase escrita pela pessoa fica.
const ASSINATURA_DE_APARELHO = [
  /^\s*(obter o|baixe o|get) outlook (para|for) (ios|android)\s*(<[^>]*>)?\s*$/i,
  /^\s*(enviado|enviada) (do|de|pelo|a partir do) (meu )?(iphone|ipad|celular|smartphone|samsung[\w ]{0,30}|galaxy[\w ]{0,30}|outlook (para|for) (ios|android))\.?\s*(<[^>]*>)?\s*$/i,
  /^\s*sent from (my )?(iphone|ipad|mobile|samsung[\w ]{0,30}|galaxy[\w ]{0,30}|outlook (for )?(ios|android))\.?\s*(<[^>]*>)?\s*$/i,
]

/** Folga para diferença de relógio entre o nosso servidor e o da caixa. */
const FOLGA_RELOGIO_MS = 2 * 60e3

/** Escrita antes de procurarmos a pessoa: não pode ser resposta a nós. Sem data confiável, a mensagem é aceita. */
export function anteriorAoContato(recebidaEm: Date | null, primeiroEnvio: string | null | undefined): boolean {
  const envio = primeiroEnvio ? new Date(primeiroEnvio).getTime() : NaN
  return Boolean(recebidaEm) && Number.isFinite(envio) && recebidaEm!.getTime() < envio - FOLGA_RELOGIO_MS
}

function comecaCitacao(linhas: string[], i: number): boolean {
  const l = linhas[i]
  if (/^\s*>/.test(l)) return true
  if (INICIO_DA_CITACAO.some((r) => r.test(l))) return true
  // "Em ter., 2 de dez. ... <a@b.com>\nescreveu:" (o Gmail quebra a linha)
  if (/^\s*(em|on)\s/i.test(l) && INICIO_DA_CITACAO[2].test(`${l} ${linhas[i + 1] ?? ''}`)) return true
  // Cabeçalho do Outlook: "De: ..." seguido de "Enviado:", "Data:" ou "Para:"
  return /^\s*\*?(de|from)\s*:\*?\s.+/i.test(l) && linhas.slice(i + 1, i + 5).some((x) => /^\s*\*?(enviad[oa]( em)?|sent|data|date|para|to)\s*:/i.test(x))
}

/**
 * Só o que a pessoa escreveu. O nosso email citado embaixo da resposta contém a frase de saída:
 * se ela fosse lida como texto da pessoa, quem respondeu com interesse poderia ser descadastrado.
 */
export function limparCitacao(texto: string): string {
  const linhas = (texto ?? '').replace(/\r\n?/g, '\n').split('\n')
  const corte = linhas.findIndex((_, i) => comecaCitacao(linhas, i))
  let uteis = corte < 0 ? linhas : linhas.slice(0, corte)
  // Resposta escrita embaixo ou no meio da citação: fica com tudo que não é citado.
  if (!uteis.join('').trim()) uteis = linhas.filter((l, i) => !comecaCitacao(linhas, i))
  return uteis.filter((l) => !l.includes(LINHA_SAIDA) && !ASSINATURA_DE_APARELHO.some((r) => r.test(l))).join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** "sair" na primeira linha vale mesmo com uma assinatura longa embaixo. */
export function textoDaResposta(texto: string): string {
  const limpo = limparCitacao(texto)
  const primeira = limpo.split('\n').find((l) => l.trim()) ?? ''
  return ehOptOut(primeira) ? primeira.trim() : limpo
}

export function htmlParaTexto(html: string): string {
  return (html ?? '')
    .replace(/<(style|script|blockquote)[\s\S]*?<\/\1>/gi, '')
    .replace(/<div[^>]*class="[^"]*gmail_quote[\s\S]*$/i, '')
    .replace(/<(br|\/p|\/div|\/tr|\/li)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .trim()
}

/** Ausência, férias e outros robôs, pelos cabeçalhos padrão. */
export function ehRespostaAutomatica(cabecalhos: string): boolean {
  const h = cabecalhos ?? ''
  return /^auto-submitted:\s*(?!no\b)\S/im.test(h) || /^x-autore(ply|spond):/im.test(h) || /^precedence:\s*auto[_-]reply/im.test(h)
}

export const ehAvisoDeEntrega = (remetente: string): boolean => /^(mailer-daemon|postmaster)@/i.test((remetente ?? '').trim())

/** Endereços recusados em definitivo (código 5.x.x) segundo o relatório de devolução. Falha temporária (4.x.x) não bloqueia ninguém. */
export function devolvidos(fonte: string): string[] {
  const achados = new Set<string>()
  const blocos = (fonte ?? '').replace(/\r\n?/g, '\n').split(/\n(?=final-recipient\s*:)/i).slice(1)
  for (const b of blocos) {
    const email = b.match(/^final-recipient\s*:\s*[^;\n]+;\s*<?([^\s<>]+@[^\s<>]+?)>?\s*$/im)?.[1]
    if (email && /^status\s*:\s*5\.\d+\.\d+/im.test(b)) achados.add(email.toLowerCase())
  }
  return [...achados]
}
