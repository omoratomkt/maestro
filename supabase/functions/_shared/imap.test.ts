import { assert, assertEquals, assertRejects } from 'jsr:@std/assert@1'
import { type Canal, dataImap, dataRecebida, Imap } from './imap.ts'

/** Servidor de mentira: a cada comando recebido, devolve a próxima resposta, em pedaços pequenos. */
function servidor(respostas: ((marca: string) => string)[]) {
  const recebidos: string[] = []
  let pendente = new Uint8Array(0)
  const canal: Canal = {
    read(p) {
      if (!pendente.length) return Promise.resolve(null)
      const n = Math.min(7, p.length, pendente.length)
      p.set(pendente.subarray(0, n))
      pendente = pendente.slice(n)
      return Promise.resolve(n)
    },
    write(p) {
      const linha = new TextDecoder().decode(p).trimEnd()
      recebidos.push(linha)
      pendente = new TextEncoder().encode(respostas.shift()?.(linha.split(' ')[0]) ?? '')
      return Promise.resolve(p.length)
    },
    close() {},
  }
  return { canal, recebidos }
}

const literal = (s: string) => `{${new TextEncoder().encode(s).length}}\r\n${s}`

Deno.test('dataImap usa o formato do protocolo', () => {
  assertEquals(dataImap(new Date('2026-12-03T10:00:00Z')), '03-Dec-2026')
})

Deno.test('entra, busca e lê cabeçalhos com acento sem marcar como lido', async () => {
  const cabecalho = 'From: José <jose@assoc.org>\r\nSubject: Reunião\r\nMessage-ID: <1@x>\r\n\r\n'
  const s = servidor([
    (m) => `${m} OK logado\r\n`,
    (m) => `* 3 EXISTS\r\n${m} OK [READ-ONLY]\r\n`,
    (m) => `* SEARCH 41 42\r\n${m} OK\r\n`,
    (m) => `* 1 FETCH (UID 41 INTERNALDATE "04-Dec-2026 16:36:00 -0300" BODY[HEADER] ${literal(cabecalho)})\r\n* 2 FETCH (UID 42 BODY[HEADER] ${literal('A: b\r\n\r\n')} INTERNALDATE " 4-Dec-2026 09:00:00 +0000")\r\n${m} OK\r\n`,
    (m) => `* 1 FETCH (UID 41 BODY[]<0> ${literal(cabecalho + 'Olá\r\n')})\r\n${m} OK\r\n`,
  ])
  const i = new Imap(s.canal)
  await i.entrar('a@exemplo.com', 'se"nhã')
  await i.abrirEntrada()
  assertEquals(await i.buscarDesde(new Date('2026-12-01T00:00:00Z')), [41, 42])
  const topo = await i.cabecalhos([41, 42])
  assertEquals(new TextDecoder().decode(topo.get(41)?.bytes), cabecalho)
  assertEquals([41, 42].map((u) => topo.get(u)?.recebidaEm?.toISOString()), ['2026-12-04T19:36:00.000Z', '2026-12-04T09:00:00.000Z'])
  assertEquals(dataRecebida('* 1 FETCH (UID 1)'), null)
  assertEquals([...topo.keys()], [41, 42])
  assert((await i.mensagem(41, 1000)).endsWith('Olá\r\n'))
  assert(s.recebidos[0].startsWith('m1 AUTHENTICATE PLAIN '))
  assertEquals(s.recebidos[1], 'm2 EXAMINE INBOX')
  assertEquals(s.recebidos[3], 'm4 UID FETCH 41,42 (UID INTERNALDATE BODY.PEEK[HEADER])')
})

const lista = (m: string) => `* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\HasNoChildren \\Sent) "/" "Sent"\r\n${m} OK\r\n`

Deno.test('guarda a cópia na pasta de enviados, com o tamanho em bytes', async () => {
  const bruto = 'Message-ID: <1@x>\r\n\r\nOlá\r\n'
  const s = servidor([
    lista,
    (m) => `${m} OK [READ-ONLY]\r\n`,
    (m) => `* SEARCH\r\n${m} OK\r\n`,
    () => '+ pode mandar\r\n',
    () => 'm4 OK APPEND completed\r\n',
  ])
  await new Imap(s.canal).guardarEnviado('<1@x>', bruto)
  assertEquals(s.recebidos[1], 'm2 EXAMINE "Sent"')
  assertEquals(s.recebidos[3], `m4 APPEND "Sent" (\\Seen) {${new TextEncoder().encode(bruto).length}}`)
  assertEquals(s.recebidos[4], bruto.trimEnd())
})

Deno.test('não duplica se o servidor já guardou, e avisa quando não há pasta de enviados', async () => {
  const s = servidor([lista, (m) => `${m} OK\r\n`, (m) => `* SEARCH 7\r\n${m} OK\r\n`])
  await new Imap(s.canal).guardarEnviado('<1@x>', 'x')
  assertEquals(s.recebidos.length, 3)
  const semPasta = servidor([(m) => `* LIST (\\HasNoChildren) "/" "INBOX"\r\n${m} OK\r\n`])
  await assertRejects(() => new Imap(semPasta.canal).guardarEnviado('<1@x>', 'x'), Error, 'pasta de enviados')
})

Deno.test('login recusado vira erro com o motivo, sem a senha', async () => {
  const i = new Imap(servidor([(m) => `${m} NO [AUTHENTICATIONFAILED] senha errada\r\n`]).canal)
  const e = await assertRejects(() => i.entrar('a@exemplo.com', 'segredo123'), Error, 'AUTHENTICATIONFAILED')
  assert(!e.message.includes('segredo123'))
})

Deno.test('servidor mudo estoura o prazo em vez de travar', async () => {
  let travar: ReturnType<typeof setTimeout> | undefined
  const mudo: Canal = { read: () => new Promise((r) => (travar = setTimeout(() => r(null), 60))), write: (p) => Promise.resolve(p.length), close: () => {} }
  await assertRejects(() => new Imap(mudo, 10).comando('NOOP'), Error, 'não respondeu a tempo')
  await new Promise((r) => setTimeout(r, 70))
  clearTimeout(travar)
})
