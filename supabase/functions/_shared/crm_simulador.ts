// deno-lint-ignore-file no-explicit-any
// Simulador do CRM para os testes (sem rede, sem custo). Segue o contrato fechado com o CRM em 03/11/2026:
// Authorization: Bearer <token>, X-Timestamp (janela de 5 min), X-Assinatura = HMAC-SHA256 hex de "<timestamp>.<corpo bruto>",
// X-Modo-Teste: 1 (valida e não grava), e os códigos 200, 400, 401, 409, 413, 422, 429 e 5xx. Só serve de apoio a testes.
import { hmacHex } from './hmac.ts'

export interface OpcoesCrmSimulado {
  token: string
  segredo: string
  /** "canal:valor" → categoria devolvida por contato-conhecido (o resto é "desconhecido"). */
  categorias?: Record<string, string>
  /** Responde 503 em tudo (CRM fora do ar). */
  indisponivel?: boolean
  /** Responde 429 nas próximas N chamadas. */
  limitar?: number
  /** Relógio do simulador (segundos Unix). */
  agora?: () => number
}

export interface ChamadaCrm {
  funcao: string
  corpo: any
  teste: boolean
}

const resposta = (status: number, corpo: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(corpo), { status, headers: { 'Content-Type': 'application/json', ...headers } })

export function criarCrmSimulado(opcoes: OpcoesCrmSimulado) {
  const leads = new Map<string, any>()
  const descadastrados: any[] = []
  const chamadas: ChamadaCrm[] = []
  let limitar = opcoes.limitar ?? 0
  const categorias = opcoes.categorias ?? {}
  const agora = opcoes.agora ?? (() => Math.floor(Date.now() / 1000))

  async function fetchSimulado(entrada: string | URL | Request, init: RequestInit = {}): Promise<Response> {
    const url = new URL(typeof entrada === 'string' || entrada instanceof URL ? entrada : entrada.url)
    const funcao = url.pathname.split('/').filter(Boolean).pop() ?? ''
    const cab = new Headers(init.headers)
    const raw = typeof init.body === 'string' ? init.body : ''

    if (opcoes.indisponivel) return resposta(503, { ok: false, erro: 'indisponivel' })
    if (limitar > 0) {
      limitar--
      return resposta(429, { ok: false, erro: 'limite' }, { 'Retry-After': '30' })
    }
    // autenticação
    const ts = Number(cab.get('X-Timestamp'))
    const esperada = Number.isFinite(ts) ? await hmacHex(opcoes.segredo, `${cab.get('X-Timestamp')}.${raw}`) : ''
    if (cab.get('Authorization') !== `Bearer ${opcoes.token}` || !Number.isFinite(ts) || Math.abs(agora() - ts) > 300 || cab.get('X-Assinatura') !== esperada) {
      return resposta(401, { ok: false, erro: 'nao_autorizado' })
    }
    if (raw.length > 256 * 1024) return resposta(413, { ok: false, erro: 'corpo_grande' })
    let corpo: any
    try {
      corpo = JSON.parse(raw)
    } catch {
      return resposta(400, { ok: false, erro: 'corpo_invalido', campo: 'corpo' })
    }
    const teste = cab.get('X-Modo-Teste') === '1'
    chamadas.push({ funcao, corpo, teste })

    if (funcao === 'maestro-lead') {
      if (!corpo.id_externo || !corpo.nome) return resposta(400, { ok: false, erro: 'corpo_invalido', campo: !corpo.id_externo ? 'id_externo' : 'nome' })
      const contatos = [corpo.telefone && `whatsapp:${corpo.telefone}`, corpo.email && `email:${corpo.email}`, corpo.instagram && `instagram:${String(corpo.instagram).replace(/^@/, '')}`, corpo.linkedin_url && `linkedin:${corpo.linkedin_url}`].filter(Boolean) as string[]
      if (!contatos.length) return resposta(422, { ok: false, erro: 'sem_contato' })
      if (teste) return resposta(200, { ok: true, teste: true })
      const jaExiste = leads.has(corpo.id_externo)
      if (!jaExiste) {
        const conflito = contatos.map((c) => categorias[c]).find((c) => c === 'cliente' || c === 'lead_ativo')
        if (conflito) return resposta(409, { ok: false, erro: conflito === 'cliente' ? 'contato_e_cliente' : 'contato_e_lead_do_crm' })
      }
      leads.set(corpo.id_externo, { ...(leads.get(corpo.id_externo) ?? {}), ...corpo })
      return resposta(200, { ok: true, lead_id: `lead-${corpo.id_externo}`, criado: !jaExiste })
    }
    if (funcao === 'contato-conhecido') {
      if (!Array.isArray(corpo.contatos) || corpo.contatos.length > 100) return resposta(400, { ok: false, erro: 'corpo_invalido', campo: 'contatos' })
      if (teste) return resposta(200, { ok: true, teste: true })
      return resposta(200, {
        resultados: corpo.contatos.map((c: any) => {
          const categoria = categorias[`${c.canal}:${c.valor}`] ?? 'desconhecido'
          return { canal: c.canal, valor: c.valor, categoria, pode_abordar: categoria === 'desconhecido' }
        }),
      })
    }
    if (funcao === 'maestro-descadastro') {
      if (!corpo.contato?.canal || !corpo.contato?.valor) return resposta(400, { ok: false, erro: 'corpo_invalido', campo: 'contato' })
      if (teste) return resposta(200, { ok: true, teste: true })
      descadastrados.push(corpo)
      categorias[`${corpo.contato.canal}:${corpo.contato.valor}`] = 'descadastrado'
      return resposta(200, { ok: true })
    }
    return resposta(404, { ok: false, erro: 'nao_encontrado' })
  }

  return { fetch: fetchSimulado as typeof fetch, leads, descadastrados, chamadas, categorias }
}

/** Troca o fetch global pelo do simulador durante `fn` e restaura depois. */
export async function comCrmSimulado<T>(crm: ReturnType<typeof criarCrmSimulado>, fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = crm.fetch
  try {
    return await fn()
  } finally {
    globalThis.fetch = original
  }
}

/** Dados da integração morato_crm que o simulador aceita. */
export const CONFIG_CRM_TESTE = { base_url: 'https://crm.exemplo.invalid/functions/v1', token: 'token-de-teste', signing_secret_out: 'segredo-de-teste', signing_secret_in: 'segredo-de-entrada-de-teste' }
export const OPCOES_CRM_TESTE = { token: CONFIG_CRM_TESTE.token, segredo: CONFIG_CRM_TESTE.signing_secret_out }
