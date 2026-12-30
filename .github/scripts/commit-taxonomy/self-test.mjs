#!/usr/bin/env node
// Falsification harness for the commit-taxonomy checks. Every defect found while deriving this
// repository's taxonomy is re-introduced here and the checks must catch it. Coverage that has never
// been falsified is not coverage, so when modelling is added, an injection is added with it.
//
// Each injection is proven to have taken effect before a catch is credited. Config defects are
// injected by overriding the readers a check calls, verified by requiring the same check to pass on
// the untouched tree first and to fail with the expected message after. Rule defects are injected
// into a generated commitlint config and verified by requiring commitlint to ACCEPT the message under
// the weakened config and REJECT it under the real one. An injection that leaves the verdict
// unchanged is reported as ineffective, never as a catch.
//
// Occupancy is guarded against vacuity first: a closure over zero cells of a manager would credit
// every catch below over nothing.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CHECKS, internals, repoEnv } from './checks.mjs'

const root = process.cwd()
const SANDBOX = join(root, 'node_modules/.commit-taxonomy-self-test')
const base = () => repoEnv(root, { prCommits: 0, prBody: '' })
const withOverrides = (overrides) => repoEnv(root, { prCommits: 0, prBody: '', overrides })
const commit = (message, paths) => ({ sha: 'deadbeefcafe0000', message, paths })

// Reader overrides that swap one file's parsed content, leaving every other read intact.
const patchJson = (target, mutate) => {
  const b = base()
  return { json: (rel) => (rel === target ? mutate(structuredClone(b.json(rel))) : b.json(rel)) }
}
const patchYaml = (target, mutate) => {
  const b = base()
  return { yaml: (rel) => (rel === target ? mutate(structuredClone(b.yaml(rel))) : b.yaml(rel)) }
}
const patchText = (target, mutate) => {
  const b = base()
  return { text: (rel) => (rel === target ? mutate(b.text(rel)) : b.text(rel)) }
}
const patchCommitlint = (mutate) => {
  const b = base()
  return { commitlint: () => { const c = b.commitlint(); return mutate({ ...c, rules: JSON.parse(JSON.stringify(c.rules)) }) } }
}
const patchRenovate = (mutate) => patchJson('.github/renovate.json', mutate)
const patchTaxonomySteps = (mutate) => patchYaml('.github/workflows/lint.yaml', (w) => { mutate(w.jobs['commit-taxonomy'].steps); return w })
const stepRunning = (steps, text) => {
  const step = steps.find((s) => String(s.run ?? '').includes(text))
  if (!step) throw new Error(`self-test cannot find the step running ${text}; the workflow moved under it`)
  return step
}
const RELEVANCE_CONDITION = "${{ steps.relevance.outputs.relevant != 'false' }}"

// Rules are located by what they claim, never by index, so a reordering of the file does not turn
// an injection into a no-op.
const ruleWhere = (config, predicate) => {
  const i = config.packageRules.findIndex(predicate)
  if (i === -1) throw new Error('self-test cannot find the rule it injects into; the config moved under it')
  return i
}
const internalPinsRule = (r) => Array.isArray(r.matchFileNames) && r.matchFileNames.includes('testsupport/**')
const actionsRule = (r) => Array.isArray(r.matchManagers) && r.matchManagers.includes('github-actions') && r.semanticCommitScope === 'github-actions'
const presetPinRule = (r) => Array.isArray(r.matchManagers) && r.matchManagers.includes('renovate-config')
const versionMovingRule = (r) => Array.isArray(r.matchUpdateTypes) && r.matchUpdateTypes.includes('rollback')
const goBunTypeResetRule = (r) => Array.isArray(r.matchUpdateTypes) && r.matchUpdateTypes.includes('digest') && r.semanticCommitType === 'fix' && Array.isArray(r.matchDepNames)
const goBunMajorRule = (r) => Array.isArray(r.matchUpdateTypes) && r.matchUpdateTypes.includes('major') && typeof r.commitMessagePrefix === 'string' && r.commitMessagePrefix.includes('!')

// A commitlint config that requires the real one and weakens exactly one rule. Written inside
// node_modules so that `extends: ['@commitlint/config-conventional']` still resolves.
const weakenedConfig = (name, body) => {
  mkdirSync(SANDBOX, { recursive: true })
  const path = join(SANDBOX, `${name}.cjs`)
  writeFileSync(path, `const base = require(${JSON.stringify(join(root, 'commitlint.config.js'))})\n${body}\n`)
  return path
}
const weakenRule = (name, rule) => weakenedConfig(name, `module.exports = { ...base, rules: { ...base.rules, '${rule}': [0] } }`)
const HEADER_ONLY_BREAKING = weakenedConfig('breaking-header-only', `
const headerOnly = (parsed) => {
  if (!/^\\w+(\\([^)]*\\))?!:/.test(parsed.header || '')) return [true]
  return [['feat', 'fix', 'perf', 'refactor', 'revert'].includes(parsed.type || ''), 'header-only breaking check']
}
module.exports = { ...base, plugins: [{ rules: { ...base.plugins[0].rules, 'local/breaking-type-restriction': headerOnly } }] }`)

// Offline copies of the extended presets, so a preset bump can be rehearsed before it is taken.
const offlinePresets = async (mutate) => {
  const dir = join(SANDBOX, `presets-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  const b = base()
  for (const ref of b.json('.github/renovate.json').extends ?? []) {
    const m = ref.match(/^github>ppat\/renovate-presets(?::([\w-]+))?#(.+)$/)
    if (!m) continue
    const [, name = 'default', tag] = m
    const preset = JSON.parse(await b.fetchText(`https://raw.githubusercontent.com/ppat/renovate-presets/${tag}/${name}.json`))
    writeFileSync(join(dir, `${name}.json`), JSON.stringify(mutate(name, preset), null, 2))
  }
  return dir
}
const renameUpstreamScopes = (_name, preset) => {
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk)
    if (!node || typeof node !== 'object') return
    for (const [key, value] of Object.entries(node)) {
      if (key === 'semanticCommitScope' && value) node[key] = `renamed-${value}`
      else walk(value)
    }
  }
  walk(preset)
  return preset
}
const withoutActionsPrefix = (name, preset) => {
  if (name === 'github-actions') for (const r of preset.packageRules ?? []) delete r.commitMessagePrefix
  return preset
}
// The default preset's major-update rule, located by what it claims.
const presetMajorRule = (preset) => {
  const rule = (preset.packageRules ?? []).find((r) => Array.isArray(r.matchUpdateTypes) && r.matchUpdateTypes.includes('major') && typeof r.commitMessagePrefix === 'string')
  if (!rule) throw new Error('self-test cannot find the default preset\'s major-update prefix; the preset moved under it')
  return rule
}
// Rewrites one operand of the default preset's marker condition, refusing a template that lacks it.
const markerArm = (from, to) => (name, preset) => {
  if (name !== 'default') return preset
  const rule = presetMajorRule(preset)
  if (!rule.commitMessagePrefix.includes(from)) throw new Error(`self-test cannot find ${from} in the default preset's major-update prefix; the preset moved under it`)
  rule.commitMessagePrefix = rule.commitMessagePrefix.replace(from, to)
  return preset
}
// A comment-pinned workflow tool typed ci on the internal-workflows scope, the one pairing commitlint
// accepts for a type other than chore on an internal-* scope.
const internalWorkflowsPin = { matchManagers: ['custom.regex'], matchFileNames: ['.github/**'], semanticCommitType: 'ci', semanticCommitScope: 'internal-workflows' }

// --- the catalogue ---------------------------------------------------------------------------

const CASES = [
  {
    id: 'I1', check: 'closure', expect: /scope 'deps' at .* is not in scope-enum/,
    defect: 'a local rule claims a scope the enum rejects',
    overrides: patchRenovate((c) => { c.packageRules[ruleWhere(c, internalPinsRule)].semanticCommitScope = 'deps'; return c }),
  },
  {
    id: 'I2', check: 'truth', expect: /testsupport\/cmd\/pgrun\/image\.go .* renders 'fix:', a claim that a shipped artifact changed/,
    defect: 'the test PostgreSQL image left unclaimed, so its digest bump renders fix: and cuts a release for a test substrate',
    overrides: patchRenovate((c) => { const r = c.packageRules[ruleWhere(c, internalPinsRule)]; r.matchFileNames = r.matchFileNames.filter((f) => f !== 'testsupport/**'); return c }),
  },
  {
    id: 'I3', check: 'truth', expect: /renovate-config \.github\/renovate\.json .* renders 'feat!:'/,
    defect: 'the preset pin left unclaimed, so a preset major renders feat!: and cuts a release with a breaking section',
    overrides: patchRenovate((c) => {
      c.packageRules.splice(ruleWhere(c, presetPinRule), 1)
      const r = c.packageRules[ruleWhere(c, internalPinsRule)]
      r.matchFileNames = r.matchFileNames.filter((f) => f !== '.github/**')
      return c
    }),
  },
  // I4 family. No local rule writes the major-update prefix on an internal surface: the shared default
  // preset withholds its marker from a chore type or an internal-* scope, and a preset defect is fixed in
  // the preset. What must hold instead is that the fold evaluates that condition from the template, so a
  // preset bump that marks an internal major again goes red here at the pin. The shared github-actions
  // preset's own unmarked prefix is removed in each, so the default preset's condition alone decides an
  // action or runner major: an injection another rule absorbs would prove nothing.
  {
    id: 'I4-guard', check: 'closure', guard: true,
    defect: 'a major of an action or the runner, with only the default preset\'s conditional prefix deciding it, renders no breaking marker on the chore type and must NOT fire',
    presets: withoutActionsPrefix,
  },
  {
    id: 'I4', check: 'closure', expect: /'chore\(github-actions\)!: update something/,
    defect: 'a preset bump that marks every major again, internal ones included, so an action or runner major renders chore(github-actions)!:, which release-please bumps on and commitlint rejects',
    presets: (name, preset) => {
      withoutActionsPrefix(name, preset)
      if (name === 'default') presetMajorRule(preset).commitMessagePrefix = '{{semanticCommitType}}{{#if semanticCommitScope}}({{semanticCommitScope}}){{/if}}!:'
      return preset
    },
  },
  {
    id: 'I4b', check: 'truth', expect: /go\.mod \S+ major renders 'feat:' without a breaking marker/,
    defect: 'the preset withholding the marker from a shipped type, so a shipped major loses its read-before-deploying signal, which the fold must read from the template rather than assume',
    presets: markerArm("(equals semanticCommitType 'chore')", "(equals semanticCommitType 'feat')"),
  },
  {
    id: 'I4c-guard', check: 'closure', guard: true,
    defect: 'a major typed other than chore on an internal-* scope renders no breaking marker by the scope test alone and must NOT fire',
    overrides: patchRenovate((c) => { c.packageRules.push(internalWorkflowsPin); return c }),
  },
  {
    id: 'I4c', check: 'closure', expect: /'ci\(internal-workflows\)!: update something/,
    defect: 'the preset\'s scope test no longer matching internal-*, so a major typed other than chore on an internal scope renders a marker commitlint rejects',
    overrides: patchRenovate((c) => { c.packageRules.push(internalWorkflowsPin); return c }),
    presets: markerArm("0) 'internal')", "0) 'none')"),
  },
  {
    id: 'I5', check: 'truth', expect: /go\.mod go major renders 'feat:' without a breaking marker/,
    defect: 'the marker dropped from a shipped major by the go and bun groups setting the prefix back to unset',
    overrides: patchRenovate((c) => { c.packageRules.splice(ruleWhere(c, goBunMajorRule), 1); return c }),
  },
  {
    id: 'I5b', check: 'truth', expect: /go\.mod github\.com\/jackc\/pgx\/v5 rollback renders 'chore:', a hidden type, but go\.mod ships/,
    defect: 'a rollback of a shipped dependency typed chore by the preset, so a version move reaches the images with no release',
    overrides: patchRenovate((c) => { c.packageRules.splice(ruleWhere(c, versionMovingRule), 1); return c }),
  },
  {
    id: 'I5c', check: 'truth', expect: /mise mise\.toml go rollback renders 'chore:', a hidden type, but mise\.toml ships/,
    defect: 'the go and bun groups resetting only patch and digest to fix, so the internal claim over mise.toml types their rollback chore',
    overrides: patchRenovate((c) => { c.packageRules[ruleWhere(c, goBunTypeResetRule)].matchUpdateTypes = ['patch', 'digest']; return c }),
  },
  {
    id: 'I6', check: 'closure', expect: /semanticCommits resolves to 'disabled'/,
    defect: 'semantic commits switched off, so Renovate emits no type(scope) prefix at all',
    overrides: patchRenovate((c) => { c.semanticCommits = 'disabled'; return c }),
  },
  {
    id: 'I7', check: 'closure', expect: /'commitMessage'.*does not model it/,
    defect: 'a whole-message template, which replaces the prefix and bypasses every field modelled here',
    overrides: patchRenovate((c) => { c.commitMessage = '{{{commitMessageAction}}} {{{depName}}}'; return c }),
  },
  {
    id: 'I8', check: 'closure', expect: /'prTitle'.*does not model it/,
    defect: 'a pull request title template, which makes the linted commit header and the landing title two strings',
    overrides: patchRenovate((c) => { c.packageRules[ruleWhere(c, actionsRule)].prTitle = 'bump {{depName}}'; return c }),
  },
  {
    id: 'I9', check: 'closure', expect: /uses matchCurrentVersion, which the fold does not model/,
    defect: 'a matcher the fold cannot evaluate on a rule that sets a header field',
    overrides: patchRenovate((c) => { c.packageRules[ruleWhere(c, actionsRule)].matchCurrentVersion = '<1.0.0'; return c }),
  },
  {
    id: 'I10', check: 'closure', expect: /pull-request-title-pattern renders 'release 1\.2\.3', which commitlint rejects/,
    defect: 'a release-please title pattern rendering a header the gate rejects',
    overrides: patchJson('release-please-config.json', (c) => { c['pull-request-title-pattern'] = 'release ${version}'; return c }),
  },
  {
    id: 'I11a', check: 'self-consistency', expect: /entry for type 'style', which type-enum rejects/,
    defect: 'the changelog grows a section for a type the enum rejects',
    overrides: patchJson('release-please-config.json', (c) => { c['changelog-sections'].push({ type: 'style', section: 'Style' }); return c }),
  },
  {
    id: 'I11b', check: 'self-consistency', expect: /type 'style' is legal but has no changelog-sections entry/,
    defect: 'a type becomes legal with no changelog section, so a window holding only that type cuts no release',
    overrides: patchCommitlint((c) => { c.rules['type-enum'][2].push('style'); return c }),
  },
  {
    id: 'I11c', check: 'self-consistency', expect: /names 'deps', which the enums reject/,
    defect: 'a local commitlint rule reasons over a scope the enum rejects, so the predicate can never fire',
    overrides: (() => { const b = base(); return { commitlintSource: () => `${b.commitlintSource()}\nconst DEAD_SCOPES = ['deps']\n` } })(),
  },
  {
    id: 'I12a', check: 'self-consistency', expect: /commit-taxonomy job has a needs:/,
    defect: 'the job given a needs:, so an upstream failure makes it report skipped, which satisfies the required context',
    overrides: patchYaml('.github/workflows/lint.yaml', (w) => { w.jobs['commit-taxonomy'].needs = ['detect-changes']; return w }),
  },
  {
    id: 'I12e', check: 'self-consistency', expect: /commit-messages job has a needs:/,
    defect: 'the commit-messages job given a needs:, so it can report skipped, which satisfies the required context',
    overrides: patchYaml('.github/workflows/lint.yaml', (w) => { w.jobs['commit-messages'].needs = ['detect-changes']; return w }),
  },
  {
    id: 'I12f', check: 'self-consistency', expect: /commit-messages job has the condition/,
    defect: 'the commit-messages job given a condition that is false on some pull requests, so it reports skipped on them, which satisfies the required context',
    overrides: patchYaml('.github/workflows/lint.yaml', (w) => { w.jobs['commit-messages'].if = "${{ github.event_name == 'pull_request' && github.actor != 'renovate[bot]' }}"; return w }),
  },
  {
    id: 'I12b', check: 'self-consistency', expect: /lint\.yaml filters pull_request by paths/,
    defect: 'the workflow path-gated, so the required context can never clear on a pull request that misses the filter',
    overrides: patchYaml('.github/workflows/lint.yaml', (w) => { (w.on ??= {}).pull_request = { paths: ['.github/**'] }; return w }),
  },
  {
    id: 'I12c', check: 'self-consistency', expect: /pr-title\.yaml does not run on pull_request edited/,
    defect: 'the title lint no longer re-runs when the title is edited after the last push',
    overrides: patchYaml('.github/workflows/pr-title.yaml', (w) => { (w.on ?? w[true]).pull_request.types = ['opened', 'synchronize', 'reopened']; return w }),
  },
  {
    id: 'I12g', check: 'self-consistency', expect: /step 'Emission truth' judges repository state and must carry exactly the condition .* but carries none/,
    defect: 'a repository-state step stripped of its relevance condition, so a red main fails every pull request again',
    overrides: patchTaxonomySteps((steps) => { delete stepRunning(steps, 'check-commit-taxonomy.mjs truth').if }),
  },
  {
    id: 'I12h', check: 'self-consistency', expect: /step 'Empty-scope concordance' carries the condition .* only a repository-state step may be skipped/,
    defect: 'a pull-request-state step given the relevance condition, so a claim type over a diff that ships nothing passes on every pull request relevance skips',
    overrides: patchTaxonomySteps((steps) => { stepRunning(steps, 'check-commit-taxonomy.mjs empty-scope').if = RELEVANCE_CONDITION }),
  },
  {
    id: 'I12i', check: 'self-consistency', expect: /step 'Emission closure' judges repository state and must carry exactly the condition .* but carries '\$\{\{ steps\.relevance\.outputs\.relevant == 'true' \}\}'/,
    defect: 'a repository-state step run only on an explicit true, so a relevance step that wrote nothing skips it',
    overrides: patchTaxonomySteps((steps) => { stepRunning(steps, 'check-commit-taxonomy.mjs closure').if = "${{ steps.relevance.outputs.relevant == 'true' }}" }),
  },
  {
    id: 'I12j', check: 'self-consistency', expect: /step 'Relevance - .*' has continue-on-error/,
    defect: 'the relevance step made unable to fail the job',
    overrides: patchTaxonomySteps((steps) => { stepRunning(steps, '--relevance')['continue-on-error'] = true }),
  },
  {
    id: 'I12k', check: 'self-consistency', expect: /no single step with id 'relevance'/,
    defect: 'the relevance step renamed away from the id the conditions read, so every condition reads an output that never exists',
    overrides: patchTaxonomySteps((steps) => { stepRunning(steps, '--relevance').id = 'relevant-paths' }),
  },
  {
    id: 'I12d', check: 'self-consistency', expect: /commit-msg hook runs @commitlint\/cli 20\.0\.0 and the gates run/,
    defect: 'the local commit-msg hook and the gates resolving different commitlint versions',
    overrides: patchText('.pre-commit-config.yaml', (t) => t.replace(/@commitlint\/cli@[^'"\s]+/, '@commitlint/cli@20.0.0')),
  },
  {
    id: 'I13a', check: 'message-shape', expect: /body paragraph is shaped like a conventional commit header/,
    defect: 'a body paragraph the release parser reads as a second commit',
    overrides: { commits: () => [commit('ci(internal-workflows): tidy\n\nfeat: add a feature nobody wrote\n', ['.github/workflows/lint.yaml'])] },
  },
  {
    id: 'I13b', check: 'message-shape', expect: /Release-As: footer overrides the computed version/,
    defect: 'a Release-As: footer overriding the computed version',
    overrides: { commits: () => [commit('ci(internal-workflows): tidy\n\nRelease-As: 9.9.9\n', ['.github/workflows/lint.yaml'])] },
  },
  {
    id: 'I13c', check: 'message-shape', expect: /BEGIN_COMMIT_OVERRIDE block, which replaces the release-facing message/,
    defect: 'an override block in the pull request body',
    overrides: { prBody: () => 'BEGIN_COMMIT_OVERRIDE\nfeat: whatever\nEND_COMMIT_OVERRIDE' },
  },
  {
    id: 'I14', check: 'empty-scope', expect: /type 'feat' asserts a shipped artifact changed, but no changed path ships/,
    defect: 'a claim type on the empty scope over a diff that reaches no consumer',
    overrides: { commits: () => [commit('feat: rework the test runner and the agent rules\n', ['testsupport/cmd/pgrun/image.go', 'CLAUDE.md', 'api/importtarget/target.go'])] },
  },
  {
    id: 'I14b', check: 'empty-scope', expect: /type 'feat' asserts a shipped artifact changed, but no changed path ships/,
    defect: 'a claim type over files a Dockerfile copies in with their directory but no binary links: a test, a violation file, a patch and a README',
    overrides: { commits: () => [commit('feat: rework the policies\n', ['process/policies/load_integration_test.go', 'process/policies/import_violation.go', 'process/policies/testdata/mutations/anything.patch', 'process/README.md'])] },
  },
  {
    id: 'I14c', check: 'empty-scope', guard: true,
    defect: 'a claim type over a file of a binary\'s build graph, a file of a deleted package directory\'s Go code, and a browser source the image copies in must NOT fire',
    overrides: { commits: () => [
      commit('feat: rework the Session\n', ['process/sessions/sessions.go']),
      commit('refactor: drop a helper\n', ['process/sessions/removed.go']),
      commit('fix: correct a screen\n', ['ui/browser/src/app.tsx']),
    ] },
  },
  {
    id: 'I14d', check: 'empty-scope', expect: /threw: the build graph of .* holds no file of this module/,
    defect: 'a build graph read as empty, which would leave every Go change unshipped',
    overrides: { goBuildGraph: () => ({ files: new Set(), dirs: new Set() }), commits: () => [commit('feat: anything\n', ['process/sessions/sessions.go'])] },
  },
  {
    id: 'I15', check: 'named-scope', expect: /scope 'agents' does not cover README\.md, and no changed path is in its footprint/,
    defect: 'a named scope on a diff touching nothing in its footprint',
    overrides: { commits: () => [commit('docs(agents): describe the layout\n', ['README.md'])] },
  },
  {
    id: 'I15c', check: 'named-scope', expect: /scope 'renovate' means a version moved and nothing else did, but the diff also changes mise\.toml/,
    defect: 'a line-level scope on a diff that also hand-edits another surface',
    overrides: { commits: () => [commit('chore(renovate): bump the preset\n', ['.github/renovate.json', 'mise.toml'])] },
  },
  {
    id: 'I15b', check: 'named-scope', guard: true,
    defect: 'a named scope on a diff scoped to what motivated it, with paths outside the footprint beside it, must NOT fire',
    overrides: { commits: () => [commit('ci(internal-workflows): enforce the vocabulary\n', ['.github/workflows/lint.yaml', '.claude/rules/commits.md', 'docs/adr/README.md'])] },
  },
  {
    id: 'I16', check: 'truth', expect: /packaging\/tests\/chainsaw\/kind\.yaml pinned-thing minor renders 'feat:'/,
    defect: 'a new comment-pinned version in an unshipped directory, which the emitter would type by update type',
    overrides: (() => {
      const b = base()
      const file = 'packaging/tests/chainsaw/kind.yaml'
      return {
        tracked: () => [...b.tracked(), file],
        text: (rel) => (rel === file ? '# renovate: datasource=github-releases depName=pinned-thing\nversion: "1.0.0"\n' : b.text(rel)),
      }
    })(),
  },
  {
    id: 'I17', check: 'closure', expect: /packaging\/chart\/Chart\.lock \(helmv3\) is read by a Renovate manager this check does not model/,
    defect: 'a dependency file only an unmodelled manager reads, whose headers would be emitted and never enumerated',
    overrides: (() => { const b = base(); return { tracked: () => [...b.tracked(), 'packaging/chart/Chart.lock'] } })(),
  },
  {
    id: 'I18', check: 'truth', expect: /claimed by github>ppat\/renovate-presets#[^ ]+ \(top level\), a shared preset/,
    defect: 'the shipped empty scope inherited from the preset rather than claimed locally, so a preset rename would move every shipped header',
    overrides: patchRenovate((c) => { delete c.semanticCommitScope; return c }),
  },
  {
    id: 'I19', check: 'truth', expect: /bun ui\/browser\/package\.json \S+ \S+ renders 'chore\(internal-dependencies\):', a hidden type, but ui\/browser\/package\.json ships/,
    defect: 'every bun dependency grouped under the bun runtime group\'s name, as the shared dev-tools preset does, so internal devDependency updates ride a shipped branch under one header',
    overrides: patchRenovate((c) => { c.packageRules.push({ matchManagers: ['bun'], groupName: '{{manager}}' }); return c }),
  },
  {
    id: 'I20', check: 'truth', guard: true,
    defect: 'bun dependencies grouped by package name, as the shared dev-tools preset groups language runtimes, must render one group per package and NOT mix a shipped and an internal dependency',
    overrides: patchRenovate((c) => { c.packageRules.push({ matchManagers: ['bun'], matchDepTypes: ['dependencies', 'devDependencies'], groupName: '{{packageName}}' }); return c }),
  },
  // Rule defects, proven against commitlint itself.
  { id: 'R1', reject: 'feat(internal-workflows): speed up the lint job', accept: 'ci(internal-workflows): speed up the lint job', defect: 'a claim type on an internal scope' },
  { id: 'R2', reject: 'chore(internal-dependencies)!: update pre-commit packages (major)', accept: 'chore(internal-dependencies): update pre-commit packages (major)', defect: 'a dependency major cutting a release of the artifacts' },
  { id: 'R3', reject: 'chore(agents): tidy\n\nsome prose\nBREAKING-CHANGE: everything\n', accept: 'chore(agents): tidy\n\nsome prose\n', defect: 'a mid-body breaking marker, which the release layer honours and a header lint cannot see' },
  { id: 'R4', reject: 'build: lay out the tooling', accept: 'ci(internal-workflows): lay out the tooling', defect: 'a hidden type with no local meaning, whose use would vanish silently' },
  { id: 'R5', reject: 'style: reflow the comments', accept: 'docs: reflow the comments', defect: 'a rendered type for cosmetic change, which would cut a release' },
  { id: 'R6', reject: 'ci: tidy the workflow', accept: 'ci(internal-workflows): tidy the workflow', defect: 'continuous-integration machinery on the empty scope, where it would read as shipped or repository-level' },
  { id: 'R7', reject: 'feat(core): add the gate', accept: 'feat: add the gate', defect: 'a component name as a scope, which the labels carry and the enum refuses' },
  { id: 'R8', reject: 'chore(internal-workflows): tidy\n\nBREAKING CHANGE: the workflows moved\n', weakened: HEADER_ONLY_BREAKING, defect: 'the breaking-marker rule reverted to regexing the header only, which passes every footer spelling' },
  { id: 'R9', reject: 'feat(): rework everything', weakened: weakenRule('no-empty-parens-off', 'local/no-empty-parens'), defect: 'the empty-parens rule removed, so a header that looks scoped silently carries the empty scope\'s claim' },
  { id: 'R10', reject: 'fix(agents): correct the rule', weakened: weakenRule('pairing-off', 'local/type-scope-pairing'), defect: 'the pairing rule removed, so a claim type sits on an internal scope' },
]

// --- runner ----------------------------------------------------------------------------------

const results = []
const record = (id, verdict, detail) => { results.push({ id, verdict, detail }); console.log(`  ${verdict.padEnd(11)} ${id}  ${detail}`) }
const run = async (name, env) => {
  try { return await CHECKS[name](env) } catch (e) { return { fail: [`threw: ${e.message}`], note: [] } }
}

console.log('occupancy: every modelled manager must have cells, or a catch below is credited over nothing')
{
  const { cells } = internals.occupancy(base())
  const expected = { gomod: 2, dockerfile: 2, mise: 2, bun: 3, 'pre-commit': 1, 'github-actions': 2, 'custom.regex': 2, 'renovate-config': 1 }
  for (const [manager, minimum] of Object.entries(expected)) {
    const n = cells.filter((c) => c.manager === manager).length
    if (n < minimum) record(`occupancy-${manager}`, 'VACUOUS', `${n} cell(s) for ${manager}, fewer than the ${minimum} this tree is known to hold`)
    else console.log(`  ok          ${manager}: ${n} cells`)
  }
  for (const must of [['custom.regex', 'testsupport/cmd/pgrun/image.go'], ['renovate-config', '.github/renovate.json'], ['github-actions', '.github/workflows/lint.yaml'], ['bun', 'ui/browser/package.json'], ['mise', 'mise.toml'], ['gomod', 'go.mod']]) {
    if (!cells.some((c) => c.manager === must[0] && c.packageFile === must[1])) record(`occupancy-${must[1]}`, 'VACUOUS', `no ${must[0]} cell extracted from ${must[1]}`)
  }
}

console.log('\nbaseline: every check must pass on the untouched tree, or a catch below proves nothing')
for (const name of Object.keys(CHECKS)) {
  const { fail } = await run(name, base())
  if (fail.length) record(name, 'BASELINE-RED', fail.join(' / '))
  else console.log(`  ok          ${name}`)
}

console.log('\ninjections')
for (const c of CASES) {
  if (c.reject !== undefined) {
    const rejected = base().lint(c.reject)
    if (rejected.accepted) { record(c.id, 'NOT CAUGHT', `${c.defect}: commitlint accepted it`); continue }
    const control = c.weakened ? base().lint(c.reject, c.weakened) : base().lint(c.accept)
    if (!control.accepted) { record(c.id, 'INEFFECTIVE', `${c.defect}: the control is rejected too, so the rejection is not attributable`); continue }
    record(c.id, 'caught', c.defect)
    continue
  }
  const before = await run(c.check, base())
  const injected = await run(c.check, c.presets
    ? repoEnv(root, { prCommits: 0, prBody: '', overrides: c.overrides, offlinePresets: await offlinePresets(c.presets) })
    : withOverrides(c.overrides))
  if (c.guard) {
    if (injected.fail.length) record(c.id, 'NOT CAUGHT', `${c.defect}: ${c.check} fired: ${injected.fail.join(' / ')}`)
    else record(c.id, 'held', c.defect)
    continue
  }
  if (before.fail.length) { record(c.id, 'INCONCLUSIVE', `${c.defect}: ${c.check} was already red before injection`); continue }
  if (!injected.fail.length) { record(c.id, 'NOT CAUGHT', `${c.defect}: ${c.check} still passes, so the injection changed nothing the check reads`); continue }
  if (!injected.fail.some((f) => c.expect.test(f))) { record(c.id, 'WRONG CATCH', `${c.defect}: ${c.check} failed for another reason: ${injected.fail.join(' / ')}`); continue }
  record(c.id, 'caught', c.defect)
}

// P1: the preset-bump rehearsal, guarded in both directions. After this repository claims every
// scope locally, an upstream rename must move no header, so the guard is that closure and truth stay
// green under a renamed preset, and the falsifier is that truth goes red once the local claims are
// gone, without which the guard would be satisfied by a check that reads nothing.
{
  const dir = await offlinePresets(renameUpstreamScopes)
  const renamed = repoEnv(root, { prCommits: 0, prBody: '', offlinePresets: dir })
  const guard = [...(await run('closure', renamed)).fail, ...(await run('truth', renamed)).fail]
  if (guard.length) record('P1-guard', 'NOT CAUGHT', `an upstream scope rename reaches this repository's headers: ${guard.join(' / ')}`)
  else record('P1-guard', 'held', 'an upstream scope rename moves no header here')

  const stripped = repoEnv(root, {
    prCommits: 0, prBody: '', offlinePresets: dir,
    overrides: patchRenovate((c) => { c.packageRules = c.packageRules.filter((r) => !r.semanticCommitScope); delete c.semanticCommitScope; return c }),
  })
  const falsifier = [...(await run('closure', stripped)).fail, ...(await run('truth', stripped)).fail]
  if (falsifier.length) record('P1-falsifier', 'caught', 'with the local claims removed, the renamed preset decides the scope')
  else record('P1-falsifier', 'NOT CAUGHT', 'the guard above is vacuous: removing the local claims changed nothing')

  const unmodelled = await offlinePresets((name, preset) => {
    if (name === 'default') preset.packageRules[0].commitMessagePrefix = '{{depName}}-chore:'
    return preset
  })
  const refuse = await run('closure', repoEnv(root, { prCommits: 0, prBody: '', offlinePresets: unmodelled }))
  if (refuse.fail.some((f) => /neither a semanticCommit\* template nor a literal header/.test(f))) record('P1-refuse', 'caught', 'a preset bump introducing an unmodelled commitMessagePrefix is refused rather than assumed harmless')
  else record('P1-refuse', 'NOT CAUGHT', `an unmodelled commitMessagePrefix passed silently: ${refuse.fail.join(' / ') || 'nothing reported'}`)
}

// Relevance: the decision that lets the repository-state steps skip a pull request. A miss turns a
// real break green, so the guard records every file a check reads and requires each to be relevant,
// and the falsifier proves the guard would see a configuration input dropped from the predicate.
{
  const b = base()
  const customManagers = b.json('.github/renovate.json').customManagers ?? []
  const synthetic = (paths, textAt = (rev, rel) => (rev === 'HEAD' ? b.textAt('HEAD', rel) : null)) => repoEnv(root, {
    prCommits: 0, prBody: '', overrides: { prChanges: () => [{ sha: 'deadbeefcafe0000', paths }], textAt },
  })
  const decide = (id, paths, expected, defect, textAt) => {
    const { relevant, reasons } = internals.relevance(synthetic(paths, textAt))
    if (relevant === expected) record(id, 'held', `${defect}: ${reasons.join('; ')}`)
    else record(id, 'NOT CAUGHT', `${defect}: relevance said ${relevant}: ${reasons.join('; ')}`)
  }
  decide('V1', ['docs/adr/README.md', 'ROADMAP.md', 'api/app/app.go', 'packaging/chart/templates/api/deployment.yaml'], false,
    'documents, Go code and a chart template holding no comment-pinned dependency change nothing a repository-state check reads')
  for (const [id, path] of [['V2a', '.github/renovate.json'], ['V2b', 'package.json'], ['V2c', 'bun.lock'], ['V2d', 'ui/browser/bun.lock'],
    ['V2e', '.github/scripts/commit-taxonomy/README.md'], ['V2f', 'packaging/chart/Chart.lock'], ['V2g', 'go.mod'], ['V2h', 'ui/Dockerfile']]) {
    decide(id, ['docs/adr/README.md', path], true, `${path} is read by a repository-state check`)
  }
  const pinned = '# renovate: datasource=github-releases depName=pinned-thing\nversion: "1.0.0"\n'
  decide('V3a', ['packaging/tests/chainsaw/kind.yaml'], true, 'a yaml file whose comment-pinned dependency the pull request removed',
    (rev) => (rev === 'deadbeefcafe0000^' ? pinned : 'version: "1.0.0"\n'))
  decide('V3b', ['packaging/tests/chainsaw/kind.yaml'], false, 'the same yaml file with no comment-pinned dependency at either end',
    () => 'version: "1.0.0"\n')
  {
    const { relevant } = internals.relevance(repoEnv(root, { prCommits: 0, prBody: '' }))
    record('V4', relevant ? 'held' : 'NOT CAUGHT', 'a run with no pull request commits, the schedule and dispatch runs, runs every check')
  }

  const read = new Set()
  const recording = repoEnv(root, {
    prCommits: 0, prBody: '', overrides: {
      text: (rel) => { read.add(rel); return b.text(rel) },
      scanText: (rel) => b.text(rel),
      commitlint: () => { read.add('commitlint.config.js'); return b.commitlint() },
    },
  })
  for (const name of Object.keys(CHECKS)) await run(name, recording)
  const missed = (inputs) => [...read].filter((path) => internals.relevantReason(path, [b.text(path)], customManagers, inputs) === null)
  const known = ['.github/renovate.json', 'commitlint.config.js', '.github/workflows/lint.yaml', '.github/workflows/release.yaml', 'go.mod']
  const absent = known.filter((path) => !read.has(path))
  if (absent.length) record('V5-guard', 'VACUOUS', `the recording saw no read of ${absent.join(', ')}, so it records nothing the checks read`)
  else if (missed(internals.CONFIGURATION_INPUTS).length) record('V5-guard', 'NOT CAUGHT', `a repository-state check reads ${missed(internals.CONFIGURATION_INPUTS).join(', ')}, and a pull request changing it is judged irrelevant`)
  else record('V5-guard', 'held', `every one of the ${read.size} files the checks read is relevant`)
  const narrowed = missed(internals.CONFIGURATION_INPUTS.filter((path) => path !== 'commitlint.config.js'))
  if (narrowed.includes('commitlint.config.js')) record('V5-falsifier', 'caught', 'with commitlint.config.js dropped from the configuration inputs, the guard names it')
  else record('V5-falsifier', 'NOT CAUGHT', 'the guard above is vacuous: dropping a configuration input changed nothing')
}

rmSync(SANDBOX, { recursive: true, force: true })

const bad = results.filter((r) => r.verdict !== 'caught' && r.verdict !== 'held')
console.log(`\n${results.length - bad.length} of ${results.length} assertions held`)
if (bad.length) {
  console.error('\nself-test FAILED: the checks below cannot be trusted:')
  for (const r of bad) console.error(`  - ${r.id} [${r.verdict}] ${r.detail}`)
  process.exit(1)
}
