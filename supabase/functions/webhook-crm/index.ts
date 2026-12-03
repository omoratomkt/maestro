// deno-lint-ignore-file no-explicit-any
// webhook-crm — avisos do CRM ao Maestro (lead fechado, perdido, reaberto, contato descadastrado, teste).
//
// URL a entregar ao CRM:  https://<projeto>.supabase.co/functions/v1/webhook-crm?ws=<workspace_id>
// Autenticação: X-Timestamp (segundos Unix, janela de 5 min) e X-Assinatura = HMAC-SHA256 hex de "<timestamp>.<corpo bruto>"
// com o segredo "CRM → Maestro" (signing_secret_in) da integração morato-crm. Sem token na URL.
// Corpo: { "tipo": "fechado|perdido|reaberto|descadastrado|teste", "id_externo": "<prospects.id>", "contato": { "canal", "valor" }, "quando": "<ISO>" }
// O CRM reenvia até receber 2xx; o mesmo aviso duas vezes é aceito. Erros são sempre genéricos.
import { aplicarAviso, assinaturaValida, LIMITE_CORPO_BYTES, segredoDeEntrada, TIPOS_AVISO, type AvisoCrm } from '../_shared/crm_entrada.ts'
import { corsHeaders, errMessage, json, serviceClient } from '../_shared/util.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const naoAutorizado = () => json({ ok: false, erro: 'nao_autorizado' }, 401)

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return json({ ok: false, erro: 'metodo' }, 405)
  const ws = new URL(req.url).searchParams.get('ws')
  if (!ws || !UUID.test(ws)) return naoAutorizado()

  const raw = await req.text()
  if (raw.length > LIMITE_CORPO_BYTES) return json({ ok: false, erro: 'corpo_grande' }, 413)

  const sb = serviceClient()
  if (!(await assinaturaValida(await segredoDeEntrada(sb, ws), req.headers.get('X-Timestamp'), req.headers.get('X-Assinatura'), raw))) return naoAutorizado()

  let b: any
  try {
    b = JSON.parse(raw)
  } catch {
    return json({ ok: false, erro: 'corpo_invalido' }, 400)
  }
  if (!b || typeof b !== 'object' || !(TIPOS_AVISO as readonly string[]).includes(b.tipo)) return json({ ok: false, erro: 'corpo_invalido', campo: 'tipo' }, 400)
  if (b.tipo === 'descadastrado' && !(b.contato?.canal && b.contato?.valor) && !b.id_externo) return json({ ok: false, erro: 'corpo_invalido', campo: 'contato' }, 400)

  try {
    const aviso: AvisoCrm = {
      tipo: b.tipo,
      id_externo: typeof b.id_externo === 'string' ? b.id_externo : undefined,
      contato: b.contato && typeof b.contato === 'object' ? { canal: String(b.contato.canal ?? ''), valor: String(b.contato.valor ?? '') } : undefined,
      telefone: typeof b.telefone === 'string' ? b.telefone : undefined,
      quando: typeof b.quando === 'string' ? b.quando : undefined,
    }
    const resultado = await aplicarAviso(sb, ws, aviso)
    return json(b.tipo === 'teste' ? { ok: true, ignorado: 'teste' } : { ok: true, resultado })
  } catch (e) {
    console.error('webhook-crm', errMessage(e))
    return json({ ok: false, erro: 'indisponivel' }, 500)
  }
})
