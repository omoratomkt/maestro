-- 026: integração com o CRM, etapas B e C e relay (aditiva)
--  1) crm_sincronizacao: fila de saída para o CRM (lead/briefing e descadastro), uma linha por lead ou contato, com reenvio. Só as Edge Functions (service_role).
--  2) prospect_estado.pausa_humano: "uma pessoa assumiu esta conversa": a IA não propõe nem responde neste lead até alguém devolvê-lo.
--  3) leads_qualificados.crm_sem_resposta_em: marca o aviso "sem resposta" já enviado ao CRM (uma vez por silêncio).
--  4) eventos_recebidos.max_tentativas: o relay para o CRM tenta por muito mais tempo que o processamento normal.
-- O status 'perdido' do prospect não precisa de alteração: prospects.status é texto livre.

-- ───────────────────────────── 1) fila de saída para o CRM
-- Cada linha é o ÚLTIMO estado a entregar (o CRM é idempotente por id_externo): uma mudança nova sobrescreve a anterior que ainda não foi enviada.
CREATE TABLE crm_sincronizacao (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id         UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  funcao               TEXT NOT NULL CHECK (funcao IN ('lead', 'descadastro')),
  chave                TEXT NOT NULL,   -- lead: id do prospect · descadastro: "canal:valor"
  payload              JSONB NOT NULL,  -- corpo exato da chamada ao CRM
  payload_hash         TEXT NOT NULL,   -- confirma que o que foi enviado é o que está na fila (uma mudança no meio do envio não se perde)
  status               TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente', 'enviado', 'erro', 'rejeitado')),
  tentativas           INTEGER NOT NULL DEFAULT 0,
  proxima_tentativa_em TIMESTAMPTZ NOT NULL DEFAULT now(),
  erro                 TEXT,
  criado_em            TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_em        TIMESTAMPTZ NOT NULL DEFAULT now(),
  enviado_em           TIMESTAMPTZ,
  UNIQUE (workspace_id, funcao, chave)
);
CREATE INDEX idx_crm_sincronizacao_fila ON crm_sincronizacao (proxima_tentativa_em) WHERE status IN ('pendente', 'erro');
ALTER TABLE crm_sincronizacao ENABLE ROW LEVEL SECURITY;  -- sem policies: nenhum usuário lê ou escreve; a service_role ignora o RLS

-- ───────────────────────────── 2) pessoa assumiu a conversa
ALTER TABLE prospect_estado ADD COLUMN pausa_humano BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE prospect_estado ADD COLUMN pausa_humano_em TIMESTAMPTZ;

-- ───────────────────────────── 3) aviso de silêncio já enviado ao CRM
ALTER TABLE leads_qualificados ADD COLUMN crm_sem_resposta_em TIMESTAMPTZ;

-- ───────────────────────────── 4) tentativas por evento
ALTER TABLE eventos_recebidos ADD COLUMN max_tentativas INTEGER NOT NULL DEFAULT 5;
