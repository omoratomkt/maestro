// deno-lint-ignore-file no-explicit-any
// mensagem-enviar — conversa assumida por uma pessoa na Caixa de Entrada (precisa de login; o RLS decide quem vê o prospect).
// POST { action: 'enviar', prospect_id, canal, texto }   envia a mensagem e deixa a IA pausada neste lead
// POST { action: 'assumir', prospect_id }                pausa a IA neste lead sem enviar nada
// POST { action: 'devolver', prospect_id }               a IA volta a tratar o lead a partir da próxima mensagem dele
import { createClient } from 'npm:@supabase/supabase-js@2'
import { assumirConversa, devolverConversa, enviarMensagemManual } from '../_shared/conversa.ts'
import { callerCanSee, corsHeaders, errMessage, json, readJson, serviceClient } from '../_shared/util.ts'

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405)
  const auth = req.headers.get('Authorization')
  if (!auth) return json({ error: 'Não autorizado' }, 401)

  const b = await readJson(req)
  if (!b?.prospect_id || typeof b.prospect_id !== 'string') return json({ error: 'prospect_id é obrigatório' }, 400)
  if (!(await callerCanSee(req, 'prospects', b.prospect_id))) return json({ error: 'Prospect não encontrado' }, 404)

  const asCaller = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } })
  const { data: me } = await asCaller.auth.getUser()
  const sb = serviceClient()

  try {
    if (b.action === 'assumir') {
      await assumirConversa(sb, b.prospect_id)
      return json({ ok: true })
    }
    if (b.action === 'devolver') {
      await devolverConversa(sb, b.prospect_id)
      return json({ ok: true })
    }
    if (b.action === 'enviar') {
      const r = await enviarMensagemManual(sb, { prospect_id: b.prospect_id, canal: String(b.canal ?? ''), texto: String(b.texto ?? ''), usuario_id: me?.user?.id ?? null })
      return json(r, r.ok ? 200 : 422)
    }
    return json({ error: 'action inválida' }, 400)
  } catch (e) {
    console.error('mensagem-enviar', errMessage(e))
    return json({ error: 'Erro interno' }, 500)
  }
})
