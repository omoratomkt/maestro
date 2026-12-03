// deno-lint-ignore-file no-explicit-any
// Conversa assumida por uma pessoa (Caixa de Entrada). Enquanto a pessoa conversa, a IA fica pausada naquele lead
// (prospect_estado.pausa_humano): não propõe, não responde e não agenda follow-up. Pedido de saída continua valendo sempre.
import { upsertEstado } from './agent.ts'
import { SENDABLE } from './channels.ts'
import { ERRO_CRM, ERRO_HORARIO, ERRO_LIMITE, ERRO_RITMO, executeAction } from './execute.ts'
import type { SB } from './util.ts'

/** A IA sai deste lead e as propostas dela que ainda não foram enviadas são canceladas. */
export async function assumirConversa(sb: SB, prospect_id: string) {
  await upsertEstado(sb, prospect_id, { aguardando: 'nenhum', proxima_acao_em: null, pausa_humano: true, pausa_humano_em: new Date().toISOString() })
  await sb.from('fila_acoes').update({ status: 'cancelada' }).eq('prospect_id', prospect_id).in('status', ['pendente', 'aprovada']).is('executada_em', null)
}

/** A IA volta a tratar o lead a partir da próxima mensagem dele. Nada é proposto sozinho. */
export async function devolverConversa(sb: SB, prospect_id: string) {
  await upsertEstado(sb, prospect_id, { aguardando: 'nenhum', proxima_acao_em: null, pausa_humano: false, pausa_humano_em: null })
}

export interface ResultadoEnvioManual {
  ok: boolean
  detalhe: string
  /** Aceita, mas ainda não enviada (fora do horário comercial, limite do dia, intervalo entre emails, CRM sem confirmar): sai sozinha no ciclo seguinte. */
  aguardando: boolean
}

/**
 * Mensagem escrita por uma pessoa. Passa pelo mesmo caminho de todo envio (lista de supressão, horário comercial, limite diário,
 * confirmação do CRM no primeiro contato), então nada sai por fora das regras.
 */
export async function enviarMensagemManual(sb: SB, o: { prospect_id: string; canal: string; texto: string; usuario_id: string | null; relogio?: Date }): Promise<ResultadoEnvioManual> {
  const texto = o.texto.trim()
  if (!texto) return { ok: false, detalhe: 'Escreva a mensagem.', aguardando: false }
  if (texto.length > 4000) return { ok: false, detalhe: 'A mensagem passa de 4000 caracteres.', aguardando: false }
  if (!(SENDABLE as string[]).includes(o.canal)) return { ok: false, detalhe: 'Este canal não tem envio implementado.', aguardando: false }
  const { data: p } = await sb.from('prospects').select('id, workspace_id, campanha_id, whatsapp, email, instagram_handle').eq('id', o.prospect_id).maybeSingle()
  if (!p) return { ok: false, detalhe: 'Prospect não encontrado.', aguardando: false }
  if (o.canal === 'whatsapp' && !p.whatsapp) return { ok: false, detalhe: 'Este contato não tem WhatsApp.', aguardando: false }
  if (o.canal === 'email' && !p.email) return { ok: false, detalhe: 'Este contato não tem email.', aguardando: false }
  if (o.canal === 'instagram' && !p.instagram_handle) return { ok: false, detalhe: 'Este contato não tem Instagram.', aguardando: false }

  await assumirConversa(sb, p.id)
  const { data: acao, error } = await sb
    .from('fila_acoes')
    .insert({
      workspace_id: p.workspace_id,
      prospect_id: p.id,
      campanha_id: p.campanha_id,
      tipo: 'resposta',
      canal: o.canal,
      mensagem: texto,
      mensagem_editada: texto, // marca o autor como "humano" no histórico
      razao: 'Mensagem escrita por uma pessoa na Caixa de Entrada',
      status: 'aprovada',
      aprovada_por: o.usuario_id,
      aprovada_em: new Date().toISOString(),
    })
    .select('id')
    .single()
  if (error || !acao) return { ok: false, detalhe: `Não foi possível registrar a mensagem: ${error?.message ?? 'sem retorno'}`, aguardando: false }

  const r = await executeAction(sb, acao.id, o.relogio)
  if (r.ok) return { ok: true, detalhe: 'Mensagem enviada.', aguardando: false }
  const espera = [ERRO_HORARIO, ERRO_LIMITE, ERRO_RITMO, ERRO_CRM].some((x) => r.detalhe.startsWith(x))
  if (espera) return { ok: true, detalhe: r.detalhe, aguardando: true }
  // Falha de verdade (canal recusou, contato suprimido...): a ação não fica parada na fila.
  await sb.from('fila_acoes').update({ status: 'cancelada' }).eq('id', acao.id).is('executada_em', null)
  return { ok: false, detalhe: r.detalhe, aguardando: false }
}
