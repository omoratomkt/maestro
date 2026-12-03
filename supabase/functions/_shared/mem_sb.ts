// deno-lint-ignore-file no-explicit-any
// Banco em memória para testes (só o que as Edge Functions usam): guarda estado de verdade, ao contrário do fake_sb.ts,
// que devolve sempre a mesma lista. Suporta select/insert/upsert/update/delete, eq, neq, is, in, like, ilike, lt, lte, gt, gte, not(is),
// order, limit, single, maybeSingle e contagem. Coluna "a->>b" lê o campo b do JSON a. Colunas com "." (junções) são ignoradas nos filtros.
// Qualquer método que não existe aqui lança erro, para um teste nunca passar por engano.

export interface Chamada {
  tabela: string
  op: string
  args: any[]
}

const ESPECIAIS = /[.*+?^${}()|[\]\\]/g
const literal = (c: string) => c.replace(ESPECIAIS, '\\$&')

/** Padrão LIKE do SQL (% e _, com \ para escapar) como expressão regular. */
function padrao(p: string, ignorarCaixa: boolean): RegExp {
  let re = ''
  for (let i = 0; i < p.length; i++) {
    const ch = p[i]
    if (ch === '\\' && i + 1 < p.length) re += literal(p[++i])
    else if (ch === '%') re += '.*'
    else if (ch === '_') re += '.'
    else re += literal(ch)
  }
  return new RegExp(`^${re}$`, ignorarCaixa ? 'i' : '')
}

export function memSb(seed: Record<string, any[]> = {}) {
  const db: Record<string, any[]> = JSON.parse(JSON.stringify(seed))
  const chamadas: Chamada[] = []
  let seq = 0

  const valor = (r: any, col: string) => {
    const [base, campo] = col.split('->>')
    return campo === undefined ? r[col] : r[base]?.[campo]
  }
  const ignorar = (col: string) => col.includes('.')

  function from(tabela: string) {
    const rows = () => (db[tabela] ??= [])
    const q: any = { op: 'select', filtros: [] as ((r: any) => boolean)[], ordem: null, limite: null, unico: false, talvez: false, contar: false, cabeca: false, retornar: false }
    const add = (fn: (r: any) => boolean) => (q.filtros.push(fn), b)
    const log = (op: string, args: any[]) => chamadas.push({ tabela, op, args })

    function executar(): { data: any; error: any; count?: number } {
      const casam = () => rows().filter((r) => q.filtros.every((f: any) => f(r)))
      let saida: any[] = []
      if (q.op === 'insert') {
        const novos = (Array.isArray(q.payload) ? q.payload : [q.payload]).map((r: any) => ({ id: `id-${++seq}`, ...r }))
        rows().push(...novos)
        saida = novos
      } else if (q.op === 'upsert') {
        const cols: string[] = String(q.conflito ?? 'id').split(',')
        for (const r of Array.isArray(q.payload) ? q.payload : [q.payload]) {
          const existente = rows().find((x) => cols.every((c) => x[c] === r[c]))
          if (existente) {
            if (!q.ignorarDup) {
              Object.assign(existente, r)
              saida.push(existente)
            }
          } else {
            const novo = { id: `id-${++seq}`, ...r }
            rows().push(novo)
            saida.push(novo)
          }
        }
      } else if (q.op === 'update') {
        saida = casam()
        for (const r of saida) Object.assign(r, q.payload)
      } else if (q.op === 'delete') {
        saida = casam()
        db[tabela] = rows().filter((r) => !saida.includes(r))
      } else {
        saida = casam()
        if (q.ordem) {
          const { col, asc } = q.ordem
          saida = [...saida].sort((a, b) => ((valor(a, col) ?? '') < (valor(b, col) ?? '') ? -1 : (valor(a, col) ?? '') > (valor(b, col) ?? '') ? 1 : 0) * (asc ? 1 : -1))
        }
      }
      if (q.faixa) saida = saida.slice(q.faixa[0], q.faixa[1] + 1)
      if (q.limite != null) saida = saida.slice(0, q.limite)
      const copia = JSON.parse(JSON.stringify(saida))
      if (q.contar && q.cabeca) return { data: null, error: null, count: copia.length }
      if (q.op !== 'select' && !q.retornar) return { data: null, error: null }
      if (q.unico) return copia.length === 1 ? { data: copia[0], error: null } : { data: null, error: { message: `esperava 1 linha, veio ${copia.length}` } }
      if (q.talvez) return { data: copia[0] ?? null, error: null }
      return { data: copia, error: null, count: copia.length }
    }

    const b: any = {
      select: (cols?: string, opts?: { count?: string; head?: boolean }) => (log('select', [cols]), (q.retornar = true), (q.contar = Boolean(opts?.count)), (q.cabeca = Boolean(opts?.head)), b),
      insert: (p: any) => (log('insert', [p]), (q.op = 'insert'), (q.payload = p), b),
      upsert: (p: any, o?: { onConflict?: string; ignoreDuplicates?: boolean }) => (log('upsert', [p]), (q.op = 'upsert'), (q.payload = p), (q.conflito = o?.onConflict), (q.ignorarDup = Boolean(o?.ignoreDuplicates)), b),
      update: (p: any) => (log('update', [p]), (q.op = 'update'), (q.payload = p), b),
      delete: () => (log('delete', []), (q.op = 'delete'), b),
      eq: (c: string, v: any) => (log('eq', [c, v]), ignorar(c) ? b : add((r) => valor(r, c) === v)),
      neq: (c: string, v: any) => (ignorar(c) ? b : add((r) => valor(r, c) !== v)),
      is: (c: string, v: any) => add((r) => (v === null ? valor(r, c) == null : valor(r, c) === v)),
      in: (c: string, vs: any[]) => (ignorar(c) ? b : add((r) => vs.includes(valor(r, c)))),
      like: (c: string, p: string) => (ignorar(c) ? b : add((r) => padrao(p, false).test(String(valor(r, c) ?? '')))),
      ilike: (c: string, p: string) => (ignorar(c) ? b : add((r) => padrao(p, true).test(String(valor(r, c) ?? '')))),
      lt: (c: string, v: any) => add((r) => valor(r, c) != null && valor(r, c) < v),
      lte: (c: string, v: any) => add((r) => valor(r, c) != null && valor(r, c) <= v),
      gt: (c: string, v: any) => add((r) => valor(r, c) != null && valor(r, c) > v),
      gte: (c: string, v: any) => add((r) => valor(r, c) != null && valor(r, c) >= v),
      not: (c: string, op: string, v: any) => {
        if (op !== 'is') throw new Error(`memSb: not(${op}) não suportado`)
        return add((r) => (v === null ? valor(r, c) != null : valor(r, c) !== v))
      },
      order: (c: string, o?: { ascending?: boolean }) => ((q.ordem = { col: c, asc: o?.ascending !== false }), b),
      limit: (n: number) => ((q.limite = n), b),
      range: (de: number, ate: number) => ((q.faixa = [de, ate]), b),
      single: () => ((q.unico = true), (q.retornar = true), b),
      maybeSingle: () => ((q.talvez = true), (q.retornar = true), b),
      then: (ok: any, err: any) => Promise.resolve(executar()).then(ok, err),
    }
    return b
  }

  return { sb: { from } as any, db, chamadas }
}
