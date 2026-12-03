// deno-lint-ignore-file no-explicit-any
import { INTERVALO_MINIMO_MIN } from './caixa.ts'
import { sendMessage, usaCaixaPropria } from './channels.ts'
import { consultarContatos } from './crm.ts'
import { iaPausada } from './ia_controle.ts'
import { upsertEstado } from './agent.ts'
import { enviadosHoje, limiteDiario } from './limites.ts'
import { notificar } from './notify.ts'
import { carregarSupressoes, estaSuprimido, suprimir } from './suppression.ts'
import { dentroDoHorarioComercial, errMessage, nextBusinessSlot, type SB } from './util.ts'

export interface ExecuteResult {
  ok: boolean
  fila_id: string
  detalhe: string
  canal?: string
}

/** Prefixo do erro de limite; o agent-loop reenvia essas ações automaticamente no dia seguinte. */
export const ERRO_LIMITE = 'Limite diário'
/** Prefixo da resposta de horário (não é gravado como erro): a ação segue aprovada e o agent-loop a reenvia na próxima janela comercial. */
export const ERRO_HORARIO = 'Fora do horário comercial'
/** Prefixo da resposta quando o CRM não pôde confirmar o contato: o primeiro contato espera, sem erro, e o agent-loop tenta de novo. */
export const ERRO_CRM = 'CRM indisponível'
/** Prefixo da resposta de intervalo entre emails (não é gravado como erro): a ação segue aprovada e o agent-loop a envia numa próxima rodada. */
export const ERRO_RITMO = 'Intervalo entre emails'
/** Depois disto sem o CRM responder, o operador é avisado (uma vez por dia). */
const AVISO_CRM_APOS_HORAS = 3

const TENTATIVAS: Record<string, string> = {
  whatsapp: 'tentativas_whatsapp',
  email: 'tentativas_email',
  linkedin: 'tentativas_linkedin',
  instagram: 'tentativas_instagram',
}

/**
 * Envia uma ação aprovada (ou automática) pelo canal certo e registra tudo.
 * O claim em `executada_em` impede envio duplicado se duas execuções correrem ao mesmo tempo.
 */
export async function executeAction(sb: SB, fila_id: string, relogio = new Date()): Promise<ExecuteResult> {
  const { data: claimed } = await sb
    .from('fila_acoes')
    .update({ executada_em: new Date().toISOString(), erro_execucao: null })
    .eq('id', fila_id)
    .eq('status', 'aprovada')
    .is('executada_em', null)
    .select('*')
    .maybeSingle()
  if (!claimed) return { ok: false, fila_id, detalhe: 'ação não está aprovada, ou já foi executada' }

  // Interruptor geral da IA: o que sai sozinho (fluxo automático) fica parado. O envio que uma pessoa aprovou segue.
  if (claimed.fluxo_automatico_id && (await iaPausada(sb))) {
    await sb.from('fila_acoes').update({ executada_em: null, erro_execucao: null }).eq('id', fila_id)
    return { ok: false, fila_id, detalhe: 'IA pausada pelo administrador: o envio automático volta quando ela for religada.', canal: claimed.canal }
  }

  const fail = async (msg: string): Promise<ExecuteResult> => {
    await sb.from('fila_acoes').update({ executada_em: null, erro_execucao: msg.slice(0, 500) }).eq('id', fila_id)
    return { ok: false, fila_id, detalhe: msg, canal: claimed.canal }
  }

  try {
    const { data: p } = await sb.from('prospects').select('*').eq('id', claimed.prospect_id).single()
    const { data: c } = await sb.from('campanhas').select('canais').eq('id', claimed.campanha_id).single()
    const texto: string = claimed.mensagem_editada ?? claimed.mensagem

    if (p.fonte !== 'demo') {
      // Quem está na lista de supressão nunca recebe nada, mesmo com a ação já aprovada.
      if (estaSuprimido(await carregarSupressoes(sb, p.workspace_id), p)) {
        await sb.from('fila_acoes').update({ status: 'cancelada', executada_em: null, erro_execucao: 'Contato está na lista de supressão' }).eq('id', fila_id)
        await sb.from('prospects').update({ status: 'descartado', atualizado_em: new Date().toISOString() }).eq('id', p.id)
        await upsertEstado(sb, p.id, { aguardando: 'nenhum', proxima_acao_em: null })
        return { ok: false, fila_id, detalhe: 'contato na lista de supressão: envio cancelado', canal: claimed.canal }
      }
      // Mensagem a pessoa real só sai em horário comercial; a ação fica aprovada e o agent-loop a envia na próxima janela.
      // Não é falha: devolve o claim sem registrar erro, então a ação continua aprovada e o agent-loop a pega na próxima janela.
      if (!dentroDoHorarioComercial(relogio)) {
        await sb.from('fila_acoes').update({ executada_em: null, erro_execucao: null }).eq('id', fila_id)
        return { ok: false, fila_id, detalhe: `${ERRO_HORARIO}: a ação será enviada no próximo horário comercial (seg a sex, 9h às 18h, Brasília).`, canal: claimed.canal }
      }
      const [limite, usados] = await Promise.all([limiteDiario(sb, p.workspace_id, claimed.canal), enviadosHoje(sb, p.workspace_id, claimed.canal)])
      if (usados >= limite) return await fail(`${ERRO_LIMITE} de envios do canal (${limite}) atingido. A ação será enviada automaticamente amanhã.`)

      // Caixa própria: emails saem espaçados, mesmo que várias ações sejam aprovadas de uma vez.
      if (claimed.canal === 'email' && (await usaCaixaPropria(sb, p.workspace_id))) {
        const { count: recentes } = await sb
          .from('prospect_interacoes')
          .select('id, prospects!inner(workspace_id)', { count: 'exact', head: true })
          .eq('prospects.workspace_id', p.workspace_id)
          .eq('canal', 'email')
          .eq('direcao', 'out')
          .gte('enviado_em', new Date(relogio.getTime() - INTERVALO_MINIMO_MIN * 60e3).toISOString())
        if ((recentes ?? 0) > 0) {
          await sb.from('fila_acoes').update({ executada_em: null, erro_execucao: null }).eq('id', fila_id)
          return { ok: false, fila_id, detalhe: `${ERRO_RITMO}: a ação está aprovada e sai sozinha em alguns minutos (um email a cada ${INTERVALO_MINIMO_MIN} min, no mínimo).`, canal: claimed.canal }
        }
      }

      // CRM: antes do PRIMEIRO contato (a quem nunca recebeu nada nosso), confirma que o contato não é cliente, lead do CRM, perdido ou descadastrado.
      // Dúvida (CRM fora do ar) = não faz o primeiro contato: a ação segue aprovada, sem erro, e o ciclo tenta de novo.
      const { count: jaEnviados } = await sb.from('prospect_interacoes').select('id', { count: 'exact', head: true }).eq('prospect_id', p.id).eq('direcao', 'out')
      if ((jaEnviados ?? 0) === 0) {
        const consulta = await consultarContatos(sb, p.workspace_id, p)
        if (consulta.resultado === 'bloqueado') {
          const motivo = `CRM: o contato é "${consulta.categoria}" e não pode ser abordado pelo Maestro`
          if (consulta.categoria === 'descadastrado') await suprimir(sb, p.workspace_id, p, 'Descadastrado no CRM', 'importacao')
          await sb.from('fila_acoes').update({ status: 'cancelada', executada_em: null, erro_execucao: motivo }).eq('id', fila_id)
          await sb.from('prospects').update({ status: 'descartado', atualizado_em: new Date().toISOString() }).eq('id', p.id)
          await upsertEstado(sb, p.id, { aguardando: 'nenhum', proxima_acao_em: null, contexto_resumo: motivo })
          return { ok: false, fila_id, detalhe: `${motivo}: envio cancelado`, canal: claimed.canal }
        }
        if (consulta.resultado === 'indisponivel') {
          await sb.from('fila_acoes').update({ executada_em: null, erro_execucao: null }).eq('id', fila_id)
          const horasParada = (relogio.getTime() - new Date(claimed.criado_em).getTime()) / 3600e3
          if (consulta.autenticacao || horasParada >= AVISO_CRM_APOS_HORAS) {
            await notificar(sb, p.workspace_id, {
              tipo: 'crm_indisponivel',
              chave: `${p.workspace_id}:${relogio.toISOString().slice(0, 10)}`,
              assunto: 'O Maestro não consegue confirmar contatos com o CRM',
              titulo: 'Primeiros contatos parados: o CRM não responde',
              linhas: [`Motivo: ${consulta.detalhe}.`, 'Nenhuma primeira mensagem sai enquanto o CRM não confirmar que o contato pode ser abordado. As conversas em andamento continuam.', consulta.autenticacao ? 'Confira o token e o segredo de assinatura em Setup → Integrações → morato-crm.' : 'As mensagens saem sozinhas quando o CRM voltar.'],
              link: '/setup',
            }).catch(() => {})
          }
          return { ok: false, fila_id, detalhe: `${ERRO_CRM}: ${consulta.detalhe}. O primeiro contato espera e será tentado no próximo ciclo.`, canal: claimed.canal }
        }
      }
    }

    let ultimaRespostaEmail = null
    let ultimoEnvioEmail = null
    if (claimed.canal === 'email') {
      const ultima = async (direcao: 'in' | 'out') => {
        const { data } = await sb
          .from('prospect_interacoes')
          .select('metadata')
          .eq('prospect_id', p.id)
          .eq('canal', 'email')
          .eq('direcao', direcao)
          .order('enviado_em', { ascending: false })
          .limit(1)
        return data?.[0]?.metadata ?? null
      }
      ultimaRespostaEmail = await ultima('in')
      ultimoEnvioEmail = await ultima('out')
    }

    let igsid: string | null = null
    if (claimed.canal === 'instagram') {
      const { data: last } = await sb
        .from('prospect_interacoes')
        .select('metadata')
        .eq('prospect_id', p.id)
        .eq('canal', 'instagram')
        .eq('direcao', 'in')
        .order('enviado_em', { ascending: false })
        .limit(1)
      igsid = (last?.[0]?.metadata as { igsid?: string } | undefined)?.igsid ?? null
    }

    // Dados de demonstração: nada sai para ninguém; o envio é simulado para a conversa e o estado seguirem o fluxo real.
    const sent =
      p.fonte === 'demo'
        ? { provider: 'simulado', message_id: undefined, metadata: { simulado: true } }
        : await sendMessage(sb, {
            workspace_id: p.workspace_id,
            campanhaCanais: c?.canais ?? [],
            canal: claimed.canal,
            texto,
            prospect: p,
            ultimaRespostaEmail,
            ultimoEnvioEmail,
            igsid,
          })

    const agora = new Date().toISOString()
    await sb.from('prospect_interacoes').insert({
      prospect_id: p.id,
      canal: claimed.canal,
      direcao: 'out',
      conteudo: texto,
      status: 'enviado',
      enviado_em: agora,
      metadata: {
        autor: claimed.fluxo_automatico_id ? 'fluxo' : claimed.mensagem_editada ? 'humano' : 'agente',
        fila_id,
        provider: sent.provider,
        message_id: sent.message_id,
        ...sent.metadata,
      },
    })

    const encerrar = claimed.tipo === 'encerrar'
    // Lead perdido no CRM não recebe abordagem ativa: respondemos se ele escreve, mas não agendamos follow-up.
    const semProativo = encerrar || p.status === 'perdido'
    await sb
      .from('prospects')
      .update({
        status: encerrar ? 'descartado' : p.status === 'novo' ? 'em_contato' : p.status,
        primeiro_contato_em: p.primeiro_contato_em ?? agora,
        ultima_interacao_em: agora,
        canal_principal: p.canal_principal ?? claimed.canal,
        atualizado_em: agora,
      })
      .eq('id', p.id)

    const { data: estado } = await sb.from('prospect_estado').select('*').eq('prospect_id', p.id).maybeSingle()
    // Pessoa assumiu a conversa: a IA fica fora, então nada é agendado para o agente.
    const sozinha = !semProativo && estado?.pausa_humano !== true
    const col = TENTATIVAS[claimed.canal]
    // Resposta ao prospect não conta como "tentativa sem resposta"; follow-ups e primeiras mensagens contam.
    const conta = claimed.tipo !== 'resposta' && claimed.tipo !== 'encerrar'
    await upsertEstado(sb, p.id, {
      aguardando: encerrar ? 'nenhum' : 'resposta',
      proxima_acao_em: sozinha ? nextBusinessSlot(claimed.tipo === 'resposta' ? 24 : 48).toISOString() : null,
      ...(col && conta ? { [col]: (estado?.[col] ?? 0) + 1 } : {}),
      ...(col && claimed.tipo === 'resposta' ? { [col]: 0 } : {}),
    })

    if (claimed.fluxo_automatico_id) {
      const { data: f } = await sb.from('fluxos_automaticos').select('total_execucoes').eq('id', claimed.fluxo_automatico_id).single()
      await sb.from('fluxos_automaticos').update({ total_execucoes: (f?.total_execucoes ?? 0) + 1 }).eq('id', claimed.fluxo_automatico_id)
    }

    await sb.from('fila_acoes').update({ status: 'executada' }).eq('id', fila_id)
    return { ok: true, fila_id, detalhe: `enviado via ${sent.provider}`, canal: claimed.canal }
  } catch (e) {
    return await fail(errMessage(e))
  }
}
