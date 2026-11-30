// Read-only call tasks: while a task given on a phone call runs, only tools that
// read are let through. An allowlist, not a list of writers: a tool this file does
// not know (an MCP tool, a publish, a message, a schedule) is refused too. A Bash
// command passes only when every part of it is on a short list of read-only
// commands, without a flag that makes it run a program, write or open a browser;
// anything the list does not know (env prefixes, redirects, substitutions) is
// refused, and quotes are taken off a word before it is judged.

// Tools that only read, or only touch the session's own task list.
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LSP', 'ToolSearch', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'])

// Plain readers: none of their flags runs a program, writes a file or goes to the network.
const READERS = new Set(['ls', 'cat', 'head', 'tail', 'grep', 'pwd', 'wc'])
const GIT_READ = new Set(['status', 'log', 'diff', 'show'])
// gh nouns whose view and list only read. Any other word there can be an alias or an
// extension (a program of its own), and `gh api` sends any request.
const GH_NOUNS = new Set(['pr', 'issue', 'run', 'repo', 'release', 'workflow', 'label'])
const GH_READ = new Set(['view', 'list'])
// And two more that only read a pull request: its diff and its checks.
const GH_PR_READ = new Set(['diff', 'checks'])

// Flags of an allowed command that run a program, write or open a browser. Words are
// judged with their quotes removed (`"--pre=sh"` is --pre=sh to the program).
// Every command: --output writes a file.
const writesOutput = (word: string): boolean => word.startsWith('--output')
// rg: --pre and --pre-glob run a program per file, --hostname-bin runs one, -z
// (--search-zip, also inside a cluster such as -uz) runs decompression programs.
const rgRefuses = (word: string): boolean => /^--(?:pre|pre-glob|hostname-bin|search-zip)(?:=|$)/.test(word) || /^-[A-Za-z]*z/.test(word)
// git: --ext-diff and --textconv run configured programs, --show-signature and the %G
// format placeholders run gpg, --output writes. git takes any unambiguous start of a long
// option (--ext, --textc), so a flag that can be the start of one of these is refused.
// --no-ext-diff and --no-textconv only turn them off and pass.
const GIT_DENIED = ['--ext-diff', '--textconv', '--show-signature', '--output']
const gitRefuses = (word: string): boolean => {
  const name = word.split('=')[0] ?? word
  return (name.length > 2 && name.startsWith('--') && GIT_DENIED.some(d => d.startsWith(name))) || word.includes('%G')
}
// gh: --web (-w, also inside a cluster) opens a browser.
const ghRefuses = (word: string): boolean => word === '--web' || word.startsWith('--web=') || /^-[A-Za-z]*w/.test(word)

// Harmless stderr redirects are dropped before the check; every other redirect,
// substitution, background job or subshell refuses the whole command.
const QUIET = /\s2>(?:&1|\/dev\/null)(?=\s|$)/g
const UNSAFE = /[<>`&()$\n\r\\]/

const segmentIsReadOnly = (segment: string): boolean => {
  if (UNSAFE.test(segment)) return false
  const words = segment
    .trim()
    .split(/\s+/)
    .map(w => w.replace(/["']/g, ''))
    .filter(Boolean)
  const [cmd, sub, third] = words
  if (!cmd) return false
  if (words.some(writesOutput)) return false
  if (READERS.has(cmd)) return true
  if (cmd === 'rg') return !words.some(rgRefuses)
  // `git -c …` / `git --git-dir …` before the subcommand can run a configured program.
  if (cmd === 'git') return sub !== undefined && GIT_READ.has(sub) && !words.some(gitRefuses)
  // gh <noun> view|list (gh pr view 12, gh run list), gh pr diff|checks: never gh api, an alias or an extension.
  if (cmd === 'gh') {
    const reads = third !== undefined && (GH_READ.has(third) || (sub === 'pr' && GH_PR_READ.has(third)))
    return sub !== undefined && GH_NOUNS.has(sub) && reads && !words.some(ghRefuses)
  }
  return false
}

// Credential paths: never read during a call task, also by a reader. What a call
// task reads can be said on the call or land in its report; redaction is best
// effort, so these are not read at all. Matched on the path as written (the
// command's words, the tool's path argument): `~`, absolute and relative alike,
// `..` resolved, and shell globs and braces judged by what they could match.
// `secrets/` is a common name for a folder of local secret values. Shell history files
// hold tokens typed on a command line; Terraform state and variables hold provider secrets.
const CREDENTIAL_DIR = /(?:^|\/)(?:\.ssh|\.aws|\.kube|\.docker|\.gnupg|\.azure|\.oci|\.terraform\.d|secrets|\.config\/(?:gcloud|talkif|gh|op))(?:\/|$)/i
const CREDENTIAL_FILE = new RegExp(
  '^(?:' +
    [
      '\\.env(?:\\..*)?', '.+\\.env', '\\.envrc', '\\.netrc', '\\.git-credentials', '\\.npmrc', '\\.pypirc', 'id_(?:rsa|dsa|ecdsa|ed25519).*',
      'credentials(?:\\.json|\\.toml)?', '\\.credentials\\.json', '\\.claude\\.json', 'service-account.*\\.json',
      '.+\\.pem', '.+\\.key', '.+\\.(?:p12|pfx|jks|keystore)', 'kubeconfig(?:[-_][^.]*)?(?:\\.ya?ml)?', '.+\\.kubeconfig',
      '.+\\.tfvars(?:\\.json)?', '.+\\.tfstate(?:\\.backup)?', '.*_history', '\\.z?history',
    ].join('|') +
    ')$',
  'i',
)

// `a/b/../c` → `a/c`, `./` and `//` dropped; a leading `..` stays.
const normalizePath = (path: string): string => {
  const out: string[] = []
  for (const part of path.split('/')) {
    if (part === '.' || (part === '' && out.length > 0)) continue
    if (part === '..' && out.length > 0 && out[out.length - 1] !== '..' && out[out.length - 1] !== '') out.pop()
    else out.push(part)
  }
  return out.join('/').replace(/\/+$/, '')
}

const isLiteralCredentialPath = (clean: string): boolean => {
  if (!clean) return false
  if (CREDENTIAL_DIR.test(clean)) return true
  return CREDENTIAL_FILE.test(clean.split('/').pop() ?? '')
}

// Glob and brace words (`~/.ss?/id_*`, `~/.{ssh,aws}/x`, `.e{n,}v`, `*.p[e]m`): braces
// are expanded as the shell would, then each glob segment becomes a regex tried on
// credential names. A segment that also matches an ordinary name of the same shape
// (`*`, `*.json`) is generic and passes, as `grep -r` does; one that matches only
// credential names (`.*`, `id_*`, `*.p?m`) refuses the word.
const GLOB = /[*?[]/
const CREDENTIAL_NAMES = [
  '.ssh', '.aws', '.kube', '.docker', '.gnupg', '.azure', '.oci', '.terraform.d', 'secrets', '.env', '.env.local', 'prod.env', '.envrc', '.netrc', '.git-credentials', '.npmrc', '.pypirc',
  'id_rsa', 'id_ed25519', 'credentials', 'credentials.toml', 'credentials.json', '.credentials.json', '.claude.json', 'service-account.json', 'service-account-prod.json',
  'server.pem', 'server.key', 'cert.p12', 'cert.pfx', 'app.jks', 'app.keystore', 'kubeconfig', 'prod.kubeconfig', 'prod.tfvars', 'prod.tfvars.json', 'terraform.tfstate',
  'terraform.tfstate.backup', '.zsh_history', '.bash_history', 'fish_history', '.history',
]
const CONFIG_NAMES = ['gcloud', 'talkif', 'gh', 'op']
// One-letter names make a glob that only fixes the first letter (`c*`, `s*`) generic.
const ORDINARY_NAMES = ['zq9', ...'abcdefghijklmnopqrstuvwxyz'.split(''), ...['json', 'ts', 'tsx', 'js', 'mjs', 'md', 'yaml', 'yml', 'txt', 'rs', 'py', 'toml', 'log', 'sql', 'sh', 'lock', 'html', 'css'].map(ext => `zq9.${ext}`)]
const MAX_EXPANSIONS = 64

// `{a,b}` and `{a..c}` / `{1..3}` as the shell expands them; an unbalanced or
// comma-less brace stays literal (as in bash). Undefined: too many words (refused).
const expandBraces = (word: string): string[] | undefined => {
  const out: string[] = []
  const queue = [word]
  while (queue.length > 0) {
    const w = queue.shift() ?? ''
    const alternatives = firstBrace(w)
    if (alternatives === 'too-many') return undefined
    if (!alternatives) {
      out.push(w)
    } else {
      queue.push(...alternatives)
    }
    if (out.length + queue.length > MAX_EXPANSIONS) return undefined
  }
  return out
}

// The words the first expandable brace of `w` makes, or undefined when it has none.
const firstBrace = (w: string): string[] | 'too-many' | undefined => {
  for (let open = w.indexOf('{'); open >= 0; open = w.indexOf('{', open + 1)) {
    let depth = 0
    const commas: number[] = []
    for (let i = open; i < w.length; i++) {
      const c = w.charAt(i)
      if (c === '{') depth++
      else if (c === '}') {
        depth--
        if (depth === 0) {
          const head = w.slice(0, open)
          const tail = w.slice(i + 1)
          const body = w.slice(open + 1, i)
          if (commas.length > 0) {
            const parts: string[] = []
            let from = open + 1
            for (const at of commas) {
              parts.push(w.slice(from, at))
              from = at + 1
            }
            parts.push(w.slice(from, i))
            return parts.map(p => head + p + tail)
          }
          const range = /^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])$/.exec(body)
          if (range?.[1] !== undefined && range[2] !== undefined) {
            const items = rangeOf(range[1], range[2])
            return items ? items.map(p => head + p + tail) : 'too-many'
          }
          break
        }
      } else if (c === ',' && depth === 1) commas.push(i)
    }
  }
  return undefined
}

// Undefined: too many items (refused). A mixed range (`{1..a}`) stays literal.
const rangeOf = (from: string, to: string): string[] | undefined => {
  const isInt = (v: string): boolean => /^-?\d+$/.test(v)
  if (isInt(from) !== isInt(to)) return [`{${from}..${to}}`]
  const numeric = isInt(from)
  const a = numeric ? Number.parseInt(from, 10) : from.charCodeAt(0)
  const b = numeric ? Number.parseInt(to, 10) : to.charCodeAt(0)
  if (Math.abs(a - b) >= MAX_EXPANSIONS) return undefined
  const step = a <= b ? 1 : -1
  const out: string[] = []
  for (let n = a; n !== b + step; n += step) out.push(numeric ? String(n) : String.fromCharCode(n))
  return out
}

const escapeRe = (c: string): string => c.replace(/[.+^$()|{}[\]\\/]/g, '\\$&')

// One path segment's glob as a regex; an unclosed `[` is literal, as in the shell.
const segmentRegex = (glob: string): RegExp | undefined => {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i)
    const close = c === '[' ? glob.indexOf(']', i + 2) : -1
    if (c === '*') re += '.*'
    else if (c === '?') re += '.'
    else if (close > 0) {
      re += `[${glob.slice(i + 1, close).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`
      i = close
    } else re += escapeRe(c)
  }
  // As the shell does: a wildcard first does not match a leading dot.
  const lead = /^[*?[]/.test(glob) ? '(?!\\.)' : ''
  try {
    return new RegExp(`^${lead}(?:${re})$`, 'i')
  } catch {
    return undefined
  }
}

// Whether a path segment (a glob or a plain name) can be `name`.
const segmentCanBe = (segment: string, name: string): boolean =>
  GLOB.test(segment) ? (segmentRegex(segment)?.test(name) ?? true) : segment.toLowerCase() === name

const globNamesCredential = (path: string): boolean => {
  const segments = path.split('/')
  return segments.some((segment, i) => {
    const previous = segments[i - 1]
    const globHere = GLOB.test(segment)
    // `.config/<name>` where either part is a glob (`~/.c*/talkif`, `~/.config/g*`,
    // `~/.config/*`): no generic pass here, `.config` holds the credential folders.
    if ((globHere || (previous !== undefined && GLOB.test(previous))) && previous !== undefined && segmentCanBe(previous, '.config')) {
      if (CONFIG_NAMES.some(n => segmentCanBe(segment, n))) return true
    }
    if (!globHere) return false
    const re = segmentRegex(segment)
    if (!re) return true
    if (ORDINARY_NAMES.some(n => re.test(n))) return false
    return CREDENTIAL_NAMES.some(n => re.test(n))
  })
}

export const isCredentialPath = (path: string): boolean => {
  const words = expandBraces(path.replace(/["']/g, ''))
  if (!words) return true
  return words.some(word => {
    const clean = normalizePath(word)
    return isLiteralCredentialPath(clean) || (GLOB.test(clean) && globNamesCredential(clean))
  })
}

// A command names a credential path when any word, or a part of one after `=` or `:`
// (`--file=~/.aws/credentials`, `git show HEAD:.env`), is one.
export const namesCredentialPath = (command: string): boolean =>
  command
    .split(/[\s|;&]+/)
    .flatMap(word => [word, ...word.split(/[=:]/)])
    .some(isCredentialPath)

export const isReadOnlyCommand = (command: string): boolean => {
  const line = command.replace(QUIET, ' ').trim()
  if (!line) return false
  return line.split(/\|\||&&|[|;]/).every(segmentIsReadOnly)
}

/**
 * One tool call as the guard judges it. `background`: the call keeps running after
 * the task's turn ends, out of the guard's sight. `remote`: it runs where no hook of
 * this session sees its tools.
 */
export type GuardedCall = { tool: string; command?: string; paths?: readonly string[]; background?: boolean; remote?: boolean }

const readsCredential = (call: GuardedCall): boolean =>
  (call.paths ?? []).some(isCredentialPath) || (call.tool === 'Bash' && namesCredentialPath(call.command ?? ''))

const readsOnly = (call: GuardedCall): boolean => {
  if (call.background || call.remote) return false
  if (call.tool === 'Bash') return isReadOnlyCommand(call.command ?? '')
  // A subagent's own tool calls are held to this same list (see agent.spawn in register.tsx).
  if (call.tool === 'Agent') return true
  return READ_TOOLS.has(call.tool)
}

/** The deny text for a tool call, or undefined when the call only reads. */
export const readOnlyDenial = (call: GuardedCall): string | undefined => {
  if (readsCredential(call)) {
    return (
      `${call.tool} was not run: this turn came from Talkif (a phone call or another agent), and credential files (~/.ssh, ~/.aws, cloud and tool configs, .env and .envrc files, keys and certificates, kubeconfig, Terraform state and variables, shell history, credentials files) are never read in such a turn. ` +
      'Do not try another way to read it. Say which file you would check and why, so the developer can look in the terminal.'
    )
  }
  if (readsOnly(call)) return undefined
  return (
    `${call.tool} was not run: this turn came from Talkif (a phone call or another agent) and runs read-only (Talkif option callTasks: read-only). ` +
    'Only reading tools work, in the foreground. Do not try another way to make the change. Finish the task with what you found ' +
    'and say exactly what you would change, so the developer can approve it in the terminal.'
  )
}

/**
 * Which loops a call task covers. The session's own turn while a call task runs,
 * and the subagents that turn (or one of its subagents) starts: those stay covered
 * after the turn ends, as a background one outlives it. A subagent started before
 * the call task, by the developer, or by another agent outside it is never covered,
 * even while a call task runs in the same session.
 *
 * A turn the plugin started with a prompt of its own that came from no call (another
 * agent's update, question, submission or cancel; a teammate's interview answers) is covered
 * the same way, but is not a call task's turn: turnId() leaves it out.
 */
export class CallTaskScope {
  private turn: string | undefined
  private fromCall = false
  // Started by a call task: covered for good.
  private readonly covered = new Set<string>()
  // Started outside a call task: never covered.
  private readonly free = new Set<string>()
  // Spawns a call task asked for that have not answered their id yet. An agent
  // this scope has never seen is held to the guard meanwhile, so a subagent's
  // first tool call can never run before its id is known.
  private spawning = 0

  /** The call task's turn of the session, if one runs. */
  turnId(): string | undefined {
    return this.fromCall ? this.turn : undefined
  }

  /** A covered turn starts: a call task's (fromCall), or another prompt of the plugin's. */
  startTurn(turnId: string, fromCall = true): void {
    this.turn = turnId
    this.fromCall = fromCall
  }

  /** The turn ended (turnId) or a typed prompt replaced it (no id). */
  endTurn(turnId?: string): void {
    if (turnId === undefined || this.turn === turnId) {
      this.turn = undefined
      this.fromCall = false
    }
  }

  /** Whether a tool call or spawn in this loop (undefined: the session's own) is covered. */
  covers(agentId: string | undefined): boolean {
    if (agentId === undefined) return this.turn !== undefined
    if (this.covered.has(agentId)) return true
    if (this.free.has(agentId)) return false
    return this.spawning > 0
  }

  /** A spawn in `parentAgentId` begins; answers whether it is covered (pass it to spawnSettled). */
  spawnStarted(parentAgentId: string | undefined): boolean {
    const covered = this.covers(parentAgentId)
    if (covered) this.spawning++
    return covered
  }

  /** The spawn answered (agentId undefined: refused or failed). */
  spawnSettled(covered: boolean, agentId: string | undefined): void {
    if (covered) this.spawning = Math.max(0, this.spawning - 1)
    if (agentId === undefined) return
    if (covered) this.covered.add(agentId)
    else if (!this.covered.has(agentId)) this.free.add(agentId)
  }
}
