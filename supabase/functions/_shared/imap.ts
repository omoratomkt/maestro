// Leitor IMAP mínimo, só do que o Maestro usa: entrar, listar os recentes e baixar sem marcar como lido.
// Existe porque a biblioteca imapflow trava nas Edge Functions logo depois do primeiro comando (Socket timeout);
// a conexão direta do Deno, usada aqui, funciona.

export interface Canal {
  read(p: Uint8Array): Promise<number | null>
  write(p: Uint8Array): Promise<number>
  close(): void
}

export interface Resposta {
  texto: string
  literais: Uint8Array[]
}

const PRAZO_MS = 20_000
const MAIOR_LITERAL = 2_000_000
const MESES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export const dataImap = (d: Date): string => `${String(d.getUTCDate()).padStart(2, '0')}-${MESES[d.getUTCMonth()]}-${d.getUTCFullYear()}`

const base64 = (s: string): string => btoa(String.fromCharCode(...new TextEncoder().encode(s)))

async function comPrazo<T>(promessa: Promise<T>, ms: number, aoEstourar: () => void): Promise<T> {
  let relogio: ReturnType<typeof setTimeout> | undefined
  const limite = new Promise<never>((_, rejeitar) => {
    relogio = setTimeout(() => {
      aoEstourar()
      rejeitar(new Error('o servidor de leitura não respondeu a tempo'))
    }, ms)
  })
  try {
    return await Promise.race([promessa, limite])
  } finally {
    clearTimeout(relogio)
  }
}

/** Data em que o servidor recebeu a mensagem (INTERNALDATE: "04-Dec-2026 16:36:00 -0300"). Diferente do cabeçalho Date, não vem do remetente. */
export function dataRecebida(resposta: string): Date | null {
  const m = resposta.match(/\bINTERNALDATE "\s*(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}:\d{2}:\d{2} [+-]\d{4})"/i)
  if (!m) return null
  const d = new Date(`${m[1]} ${m[2]} ${m[3]} ${m[4]}`)
  return Number.isNaN(d.getTime()) ? null : d
}

export interface Cabecalho {
  bytes: Uint8Array
  recebidaEm: Date | null
}

export class Imap {
  private sobra: Uint8Array = new Uint8Array(0)
  private n = 0
  private fechado = false

  constructor(private canal: Canal, private prazo = PRAZO_MS) {}

  fechar() {
    if (this.fechado) return
    this.fechado = true
    try {
      this.canal.close()
    } catch {
      // já estava fechado
    }
  }

  private async encher() {
    const pedaco = new Uint8Array(16_384)
    const lidos = await comPrazo(this.canal.read(pedaco), this.prazo, () => this.fechar())
    if (lidos === null) throw new Error('o servidor de leitura fechou a conexão')
    const junto = new Uint8Array(this.sobra.length + lidos)
    junto.set(this.sobra)
    junto.set(pedaco.subarray(0, lidos), this.sobra.length)
    this.sobra = junto
  }

  private async linha(): Promise<string> {
    for (;;) {
      const fim = this.sobra.indexOf(10)
      if (fim >= 0) {
        const texto = new TextDecoder().decode(this.sobra.subarray(0, fim)).replace(/\r$/, '')
        this.sobra = this.sobra.slice(fim + 1)
        return texto
      }
      await this.encher()
    }
  }

  private async bytes(quantos: number): Promise<Uint8Array> {
    if (quantos > MAIOR_LITERAL) throw new Error('mensagem grande demais para ler')
    while (this.sobra.length < quantos) await this.encher()
    const parte = this.sobra.slice(0, quantos)
    this.sobra = this.sobra.slice(quantos)
    return parte
  }

  /** Uma resposta inteira do servidor: a linha e os blocos de bytes anunciados com {n}. */
  private async resposta(): Promise<Resposta> {
    let texto = await this.linha()
    const literais: Uint8Array[] = []
    for (;;) {
      const anuncio = texto.match(/\{(\d+)\}$/)
      if (!anuncio) return { texto, literais }
      literais.push(await this.bytes(Number(anuncio[1])))
      texto += ' ' + (await this.linha())
    }
  }

  private async escrever(texto: string) {
    let resto = new TextEncoder().encode(texto + '\r\n')
    while (resto.length) resto = resto.subarray(await comPrazo(this.canal.write(resto), this.prazo, () => this.fechar()))
  }

  saudacao(): Promise<string> {
    return this.linha()
  }

  /** Envia um comando e devolve as respostas soltas até o "OK" dele. "continuacao" responde ao pedido "+" do servidor. */
  async comando(texto: string, continuacao = ''): Promise<Resposta[]> {
    const marca = `m${++this.n}`
    await this.escrever(`${marca} ${texto}`)
    const soltas: Resposta[] = []
    for (;;) {
      const r = await this.resposta()
      if (r.texto.startsWith('+')) {
        await this.escrever(continuacao)
        continue
      }
      if (!r.texto.startsWith(`${marca} `)) {
        soltas.push(r)
        continue
      }
      const fim = r.texto.slice(marca.length + 1)
      if (!/^OK\b/i.test(fim)) throw new Error(`o servidor de leitura recusou: ${fim.slice(0, 200)}`)
      return soltas
    }
  }

  async entrar(usuario: string, senha: string) {
    const segredo = base64(`\0${usuario}\0${senha}`)
    await this.comando(`AUTHENTICATE PLAIN ${segredo}`, segredo)
  }

  /** Abre a caixa de entrada em modo somente leitura: nada é marcado como lido. */
  async abrirEntrada() {
    await this.comando('EXAMINE INBOX')
  }

  async buscarDesde(data: Date): Promise<number[]> {
    const r = await this.comando(`UID SEARCH SINCE ${dataImap(data)}`)
    return r.flatMap((x) => (/^\* SEARCH\b/i.test(x.texto) ? (x.texto.slice(8).match(/\d+/g) ?? []).map(Number) : []))
  }

  private async buscar(uids: string, parte: string): Promise<Map<number, Cabecalho>> {
    const achados = new Map<number, Cabecalho>()
    for (const r of await this.comando(`UID FETCH ${uids} (UID ${parte})`)) {
      const uid = r.texto.match(/^\* \d+ FETCH \(.*?\bUID (\d+)/i)?.[1]
      if (uid && r.literais[0]) achados.set(Number(uid), { bytes: r.literais[0], recebidaEm: dataRecebida(r.texto) })
    }
    return achados
  }

  cabecalhos(uids: number[]): Promise<Map<number, Cabecalho>> {
    return this.buscar(uids.join(','), 'INTERNALDATE BODY.PEEK[HEADER]')
  }

  async mensagem(uid: number, maximo: number): Promise<string> {
    const bytes = (await this.buscar(String(uid), `BODY.PEEK[]<0.${maximo}>`)).get(uid)?.bytes
    return bytes ? new TextDecoder().decode(bytes) : ''
  }

  /** Pasta de enviados da conta: a que o servidor marca como \Sent ou, sem a marca, um nome conhecido. */
  async pastaEnviados(): Promise<string | null> {
    const pastas = (await this.comando('LIST "" "*"')).flatMap((r) => {
      const m = r.texto.match(/^\* LIST \(([^)]*)\) (?:"[^"]*"|NIL) (.+)$/i)
      return m ? [{ marcas: m[1], nome: m[2].trim().replace(/^"(.*)"$/, '$1') }] : []
    })
    const marcada = pastas.find((p) => /\\Sent\b/i.test(p.marcas))
    return (marcada ?? pastas.find((p) => /^(inbox[./])?(sent( items| messages)?|enviad[oa]s|itens enviados)$/i.test(p.nome)))?.nome ?? null
  }

  /** Guarda nos enviados a mensagem que acabou de sair. Se o servidor já tiver guardado sozinho, não duplica. */
  async guardarEnviado(messageId: string, bruto: string) {
    const pasta = await this.pastaEnviados()
    if (!pasta) throw new Error('a pasta de enviados não foi encontrada')
    const nome = `"${pasta.replace(/["\\]/g, '\\$&')}"`
    await this.comando(`EXAMINE ${nome}`)
    const achadas = await this.comando(`UID SEARCH HEADER Message-ID "${messageId.replace(/["\\\r\n]/g, '')}"`)
    if (achadas.some((x) => /^\* SEARCH\s+\d/i.test(x.texto))) return
    await this.comando(`APPEND ${nome} (\\Seen) {${new TextEncoder().encode(bruto).length}}`, bruto)
  }

  async sair() {
    try {
      await this.comando('LOGOUT')
    } catch {
      // a saída é cortesia: a conexão é fechada de qualquer forma
    }
    this.fechar()
  }
}

/** Conecta com TLS e entra na conta. Em qualquer falha a conexão é fechada. */
export async function abrirImap(c: { host: string; port: number; usuario: string; senha: string }): Promise<Imap> {
  const tentativa = Deno.connectTls({ hostname: c.host, port: c.port })
  const canal = await comPrazo(tentativa, 15_000, () => void tentativa.then((x) => x.close()).catch(() => {}))
  const imap = new Imap(canal)
  try {
    await imap.saudacao()
    await imap.entrar(c.usuario, c.senha)
    return imap
  } catch (e) {
    imap.fechar()
    throw e
  }
}
