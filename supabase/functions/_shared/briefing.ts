// deno-lint-ignore-file no-explicit-any
import { PROMPT_BRIEFING } from './papeis.ts'
import { askClaude } from './anthropic.ts'
import { sincronizarLead, type ExtraLead, type Motivo } from './crm.ts'
import { notificar } from './notify.ts'
import type { SB } from './util.ts'

interface BriefingOut {
  dor_principal: string
  budget: string
  timeline: string
  e_decisor: boolean
  objecoes: string[]
  sentimento: 'positivo' | 'neutro' | 'cético'
  resumo_conversa: string
  pontos_chave: string[]
  score_temperatura: number
  proximo_passo: string
}

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['dor_principal', 'budget', 'timeline', 'e_decisor', 'objecoes', 'sentimento', 'resumo_conversa', 'pontos_chave', 'score_temperatura', 'proximo_passo'],
  properties: {
    dor_principal: { type: 'string' },
    budget: { type: 'string' },
    timeline: { type: 'string' },
    e_decisor: { type: 'boolean' },
    objecoes: { type: 'array', items: { type: 'string' } },
    sentimento: { type: 'string', enum: ['positivo', 'neutro', 'cético'] },
    resumo_conversa: { type: 'string' },
    pontos_chave: { type: 'array', items: { type: 'string' } },
    score_temperatura: { type: 'integer' },
    proximo_passo: { type: 'string' },
  },
}

export interface OpcoesBriefing extends ExtraLead {
  /** Por que o CRM está sendo atualizado. Sem isto: 'qualificado' se o lead é novo; se já existia, a atualização é silenciosa. */
  motivo?: Motivo
}

/** Gera (ou atualiza) o briefing do lead qualificado e entrega ao CRM (fila com reenvio), se a integração existir. */
export async function generateBriefing(sb: SB, prospect_id: string, opcoes: OpcoesBriefing = {}): Promise<{ lead_id: string; crm: string }> {
  const { data: jaEraLead } = await sb.from('leads_qualificados').select('id').eq('prospect_id', prospect_id).maybeSingle()
  const { data: p } = await sb.from('prospects').select('*').eq('id', prospect_id).single()
  const { data: c } = await sb.from('campanhas').select('nome, persona_produto, criterios_qualificacao').eq('id', p.campanha_id).single()
  const { data: msgs } = await sb
    .from('prospect_interacoes')
    .select('canal, direcao, conteudo, enviado_em')
    .eq('prospect_id', prospect_id)
    .order('enviado_em')
  const conversa = (msgs ?? []).map((m: any) => `[${m.enviado_em}] ${m.direcao === 'in' ? 'PROSPECT' : 'NÓS'} (${m.canal}): ${m.conteudo}`).join('\n')

  const b = await askClaude<BriefingOut>(sb, {
    workspace_id: p.workspace_id,
    prospect_id,
    origem: 'briefing',
    tier: 'sonnet',
    effort: 'low',
    system: PROMPT_BRIEFING,
    user: JSON.stringify({
      campanha: c?.nome,
      oferta: c?.persona_produto,
      criterios: c?.criterios_qualificacao,
      prospect: { empresa: p.nome_empresa, contato: p.nome_contato, cargo: p.cargo, segmento: p.segmento },
      conversa,
    }),
    schema,
    maxTokens: 2000,
  })

  const { score_temperatura, proximo_passo, ...briefing } = b
  const row = {
    workspace_id: p.workspace_id,
    prospect_id,
    briefing,
    score_temperatura: Math.min(Math.max(Math.round(score_temperatura), 1), 10),
    proximo_passo,
    atualizado_em: new Date().toISOString(),
  }
  const { data: lead, error } = await sb.from('leads_qualificados').upsert(row, { onConflict: 'prospect_id' }).select('id').single()
  if (error) throw new Error(`Falha ao salvar o lead: ${error.message}`)

  if (p.fonte !== 'demo') {
    await notificar(sb, p.workspace_id, {
      tipo: 'lead_qualificado',
      chave: lead.id,
      assunto: `Lead qualificado: ${p.nome_empresa}`,
      titulo: `${p.nome_empresa} virou um lead qualificado`,
      linhas: [
        `Contato: ${[p.nome_contato, p.cargo].filter(Boolean).join(' · ') || 'não informado'}`,
        `Dor principal: ${b.dor_principal}`,
        `Orçamento: ${b.budget} · Prazo: ${b.timeline}`,
        `Temperatura: ${row.score_temperatura}/10. Próximo passo: ${proximo_passo}`,
      ],
      link: '/pipeline',
    })
  }

  return { lead_id: lead.id, crm: await sincronizarLead(sb, prospect_id, opcoes.motivo ?? (jaEraLead ? undefined : 'qualificado'), { linhas: opcoes.linhas, reuniao: opcoes.reuniao }) }
}
