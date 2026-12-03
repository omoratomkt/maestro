import { Bot, UserRound } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import type { Interacao, ProspectContato } from '@/hooks/useProspects'
import { CANAIS_INTERACAO, labelOf } from '@/lib/constants'
import { callFunction } from '@/lib/functions'

const MAX = 4000

interface Props {
  prospect: ProspectContato
  interacoes: Interacao[]
  /** A IA está pausada neste lead (uma pessoa assumiu). */
  pausada: boolean
  onChanged: () => void
}

/** Canais em que existe contato E envio implementado. */
function canaisDisponiveis(p: ProspectContato): string[] {
  const out: string[] = []
  if (p.whatsapp) out.push('whatsapp')
  if (p.email) out.push('email')
  if (p.instagram_handle) out.push('instagram')
  return out
}

/** Responder ao lead pela Caixa de Entrada. Enviar assume a conversa: a IA fica pausada neste lead até alguém devolvê-lo. */
export function Composer({ prospect, interacoes, pausada, onChanged }: Props) {
  const canais = useMemo(() => canaisDisponiveis(prospect), [prospect])
  const sugerido = useMemo(() => {
    const ultimaRecebida = [...interacoes].reverse().find((i) => i.direcao === 'in')?.canal
    return [ultimaRecebida, prospect.canal_principal].find((c) => c && canais.includes(c)) ?? canais[0] ?? ''
  }, [interacoes, prospect.canal_principal, canais])
  const [canal, setCanal] = useState(sugerido)
  const [texto, setTexto] = useState('')
  const [trabalhando, setTrabalhando] = useState(false)

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCanal(sugerido)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTexto('')
  }, [prospect.id, sugerido])

  async function acao(action: 'assumir' | 'devolver') {
    if (action === 'devolver' && !window.confirm('Devolver a conversa à IA? Ela volta a responder a partir da próxima mensagem do lead.')) return
    setTrabalhando(true)
    const r = await callFunction('mensagem-enviar', { action, prospect_id: prospect.id })
    setTrabalhando(false)
    if (!r.ok) return toast.error(r.error ?? 'Não foi possível concluir.')
    toast.success(action === 'assumir' ? 'Você assumiu a conversa: a IA está pausada neste lead.' : 'A IA voltou a tratar este lead.')
    onChanged()
  }

  async function enviar() {
    setTrabalhando(true)
    const r = await callFunction<{ ok: boolean; detalhe: string; aguardando: boolean }>('mensagem-enviar', { action: 'enviar', prospect_id: prospect.id, canal, texto })
    setTrabalhando(false)
    if (!r.ok) return toast.error(r.error ?? 'Não foi possível enviar a mensagem.')
    if (r.data?.aguardando) toast.message(r.data.detalhe)
    else toast.success('Mensagem enviada.')
    setTexto('')
    onChanged()
  }

  return (
    <div className="mt-4 space-y-3 border-t pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        {pausada ? (
          <span className="flex items-center gap-1.5 font-medium">
            <UserRound className="size-3.5" /> Você está atendendo: a IA está pausada neste lead.
          </span>
        ) : (
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <Bot className="size-3.5" /> A IA atende este lead. Ao enviar uma mensagem, você assume a conversa.
          </span>
        )}
        {pausada ? (
          <Button type="button" variant="outline" size="sm" disabled={trabalhando} onClick={() => acao('devolver')}>
            Devolver à IA
          </Button>
        ) : (
          <Button type="button" variant="ghost" size="sm" disabled={trabalhando} onClick={() => acao('assumir')}>
            Assumir sem enviar
          </Button>
        )}
      </div>

      {canais.length === 0 ? (
        <p className="text-xs text-muted-foreground">Este contato não tem WhatsApp, email nem Instagram com envio disponível.</p>
      ) : (
        <>
          <Textarea rows={3} maxLength={MAX} value={texto} placeholder="Escreva a resposta ao lead" onChange={(e) => setTexto(e.target.value)} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs">
              <label htmlFor="composer-canal" className="text-muted-foreground">
                Enviar por
              </label>
              <select id="composer-canal" className="h-8 rounded-lg border bg-background px-2.5 text-sm" value={canal} onChange={(e) => setCanal(e.target.value)}>
                {canais.map((c) => (
                  <option key={c} value={c}>
                    {labelOf(CANAIS_INTERACAO, c)}
                  </option>
                ))}
              </select>
              <span className="text-muted-foreground">
                {texto.length} de {MAX}
              </span>
            </div>
            <Button type="button" size="sm" disabled={trabalhando || !texto.trim() || !canal} onClick={enviar}>
              {trabalhando ? 'Enviando...' : 'Enviar'}
            </Button>
          </div>
          <p className="text-[11px] text-muted-foreground">Vale a lista de supressão, o horário comercial (seg a sex, 9h às 18h) e o limite do dia. Fora do horário, a mensagem espera a próxima janela.</p>
        </>
      )}
    </div>
  )
}
