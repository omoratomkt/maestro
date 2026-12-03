import { Copy } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Field } from '@/components/campaigns/NewCampaignWizard/fields'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import type { Integracao } from '@/hooks/useIntegrations'
import { callFunction } from '@/lib/functions'
import { randomSecret, type IntegrationDef } from '@/lib/integrations'
import type { Json } from '@/types/database'

interface Props {
  def: IntegrationDef
  workspaceId: string
  current?: Integracao
  onClose: () => void
  onSave: (config: Record<string, Json>, ativo: boolean) => Promise<void>
  onRemove?: () => Promise<void>
}

export function IntegrationForm({ def, workspaceId, current, onClose, onSave, onRemove }: Props) {
  const saved = (current?.config ?? {}) as Record<string, Json>
  const [values, setValues] = useState<Record<string, string>>(
    // Campos secretos começam vazios: em branco = manter o valor salvo.
    Object.fromEntries(def.fields.map((f) => [f.key, f.secret ? '' : String(saved[f.key] ?? '')])),
  )
  const [ativo, setAtivo] = useState(current?.ativo ?? true)
  const [saving, setSaving] = useState(false)

  // O segredo salvo está criptografado no banco; para montar a URL ele é revelado por uma função restrita a super_admin.
  const [revelado, setRevelado] = useState('')
  const temWebhookSalvo = Boolean(def.webhook && current && saved.webhook_secret)
  useEffect(() => {
    if (!temWebhookSalvo) return
    let ativo = true
    void callFunction<{ webhook_secret: string | null }>('integration-save', { action: 'revelar_webhook', workspace_id: workspaceId, tipo: def.tipo }).then((r) => {
      if (ativo && r.ok && r.data?.webhook_secret) setRevelado(r.data.webhook_secret)
    })
    return () => {
      ativo = false
    }
  }, [temWebhookSalvo, workspaceId, def.tipo])

  const secretForUrl = values.webhook_secret || revelado
  const webhookUrl = def.webhook
    ? `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/${def.webhook}?ws=${workspaceId}${def.webhookSigned ? '' : `&token=${secretForUrl || '<segredo>'}`}`
    : null

  const [testando, setTestando] = useState(false)
  async function enviarTeste() {
    setTestando(true)
    const r = await callFunction<{ resultado: string }>('integration-save', { action: 'testar_aviso', workspace_id: workspaceId, tipo: def.tipo })
    setTestando(false)
    if (!r.ok) return toast.error(r.error ?? 'Não foi possível enviar o teste.')
    const resultado = r.data?.resultado ?? ''
    if (resultado === 'enviado') toast.success('Aviso de teste enviado. Confira a caixa de entrada e o spam.')
    else if (resultado === 'sem_config') toast.error('Faltam chave, remetente ou destinatários.')
    else toast.error(resultado.replace(/^erro:\s*/, '') || 'Falha ao enviar o teste.')
  }

  const [testandoCrm, setTestandoCrm] = useState(false)
  async function testarCrm() {
    setTestandoCrm(true)
    const r = await callFunction<{ ok: boolean; detalhe: string }>('integration-save', { action: 'testar_crm', workspace_id: workspaceId, tipo: def.tipo })
    setTestandoCrm(false)
    if (!r.ok) return toast.error(r.error ?? 'Não foi possível testar a conexão.')
    if (r.data?.ok) toast.success(r.data.detalhe)
    else toast.error(r.data?.detalhe ?? 'Falha ao testar a conexão.')
  }

  const [testandoCaixa, setTestandoCaixa] = useState(false)
  async function testarCaixa() {
    setTestandoCaixa(true)
    const r = await callFunction<{ ok: boolean; detalhe: string }>('integration-save', { action: 'testar_caixa', workspace_id: workspaceId, tipo: def.tipo })
    setTestandoCaixa(false)
    if (!r.ok) return toast.error(r.error ?? 'Não foi possível testar a conexão.')
    if (r.data?.ok) toast.success(r.data.detalhe)
    else toast.error(r.data?.detalhe ?? 'Falha ao testar a conexão.')
  }

  async function submit() {
    const config: Record<string, Json> = { ...saved }
    for (const f of def.fields) {
      const v = values[f.key].trim()
      if (v) config[f.key] = v
      else if (!f.secret) delete config[f.key]
    }
    const missing = def.fields.filter((f) => !f.optional && !config[f.key])
    if (missing.length) return toast.error(`Preencha: ${missing.map((m) => m.label).join(', ')}.`)

    setSaving(true)
    try {
      await onSave(config, ativo)
      toast.success('Integração salva.')
      onClose()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Erro ao salvar')
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{def.label}</DialogTitle>
          <DialogDescription>{def.note ?? 'Credenciais deste workspace. Valores salvos nunca são exibidos por inteiro.'}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {def.fields.map((f) => (
            <Field
              key={f.key}
              label={`${f.label}${f.optional ? ' (opcional)' : ''}`}
              hint={[f.hint, f.secret && saved[f.key] ? 'Salvo e criptografado. Deixe em branco para manter.' : null].filter(Boolean).join(' ') || undefined}
            >
              <div className="flex gap-2">
                {f.multiline ? (
                  <Textarea rows={3} className="font-mono text-xs" placeholder={f.placeholder} value={values[f.key]} onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} />
                ) : (
                  <Input
                    type={f.secret && f.key !== 'webhook_secret' ? 'password' : 'text'}
                    autoComplete="off"
                    placeholder={f.placeholder}
                    value={values[f.key]}
                    onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                  />
                )}
                {f.key === 'webhook_secret' ? (
                  <Button type="button" variant="outline" onClick={() => setValues({ ...values, webhook_secret: randomSecret() })}>
                    Gerar
                  </Button>
                ) : null}
              </div>
            </Field>
          ))}

          {webhookUrl ? (
            <Field label="URL do webhook (cole no provedor)" hint={def.webhookSigned ? 'Só funciona depois de salvar. A URL não leva segredo: o remetente assina cada chamada.' : 'Só funciona depois de salvar. Trate como senha: contém o segredo.'}>
              <div className="flex gap-2">
                <Input readOnly value={webhookUrl} onFocus={(e) => e.currentTarget.select()} />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  aria-label="Copiar URL"
                  disabled={!def.webhookSigned && !secretForUrl}
                  onClick={() => navigator.clipboard.writeText(webhookUrl).then(() => toast.success('URL copiada.'))}
                >
                  <Copy />
                </Button>
              </div>
            </Field>
          ) : null}

          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={ativo} onChange={(e) => setAtivo(e.target.checked)} />
            Ativa
          </label>

          {def.tipo === 'morato_crm' && current ? (
            <div className="flex items-center gap-3">
              <Button type="button" variant="outline" disabled={saving || testandoCrm} onClick={testarCrm}>
                {testandoCrm ? 'Testando...' : 'Testar conexão'}
              </Button>
              <span className="text-xs text-muted-foreground">Usa o que já está salvo. Não cria nem altera nada no CRM.</span>
            </div>
          ) : null}
          {def.tipo === 'email_caixa' && current ? (
            <div className="flex items-center gap-3">
              <Button type="button" variant="outline" disabled={saving || testandoCaixa} onClick={testarCaixa}>
                {testandoCaixa ? 'Testando...' : 'Testar conexão'}
              </Button>
              <span className="text-xs text-muted-foreground">Usa o que já está salvo. Não envia nenhum email.</span>
            </div>
          ) : null}
          {def.tipo === 'notificacoes_email' && current ? (
            <div className="flex items-center gap-3">
              <Button type="button" variant="outline" disabled={saving || testando} onClick={enviarTeste}>
                {testando ? 'Enviando...' : 'Enviar aviso de teste'}
              </Button>
              <span className="text-xs text-muted-foreground">Usa o que já está salvo. Salve antes se mudou algo.</span>
            </div>
          ) : null}
        </div>
        <div className="flex justify-between gap-2">
          {current && onRemove ? (
            <Button
              variant="ghost"
              disabled={saving}
              onClick={async () => {
                if (!window.confirm(`Remover as credenciais de ${def.label}?`)) return
                try {
                  await onRemove()
                  toast.success('Integração removida.')
                  onClose()
                } catch (e) {
                  toast.error(e instanceof Error ? e.message : 'Erro ao remover')
                }
              }}
            >
              Remover
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button variant="ghost" onClick={onClose} disabled={saving}>
              Cancelar
            </Button>
            <Button onClick={submit} disabled={saving}>
              Salvar
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
