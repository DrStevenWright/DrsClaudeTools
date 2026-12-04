// What the git pane keeps in the session's state.

/** A branch's pull request on GitHub. */
export type GitPr = {
  number: number
  url: string
  /** `open`, `merged` or `closed`. */
  state: string
  /** The commit the PR's branch pointed at on GitHub (its last pushed commit). */
  head: string
}

export type GitRepo = {
  /** The repo's top-level path, as git prints it. */
  path: string
  /** The repo argument the pane passes to the /git: commands: its absolute path. */
  arg: string
  name: string
  /** The current branch; null for a detached HEAD. */
  branch: string | null
  defaultBranch: string
  /** Files with changes (staged, unstaged or untracked). */
  changed: number
  /** Files with changes in the index. */
  staged: number
  /** True when every change is a submodule pointer. */
  isPointerOnly: boolean
  /** Commits on the branch that aren't on origin/<default> and that no merged PR carried. */
  ahead: number
  /** Commits on the branch that its merged PR carried (a squash merge leaves them off origin/<default>). */
  published: number
  /** The branch has edits parked by /git:split-commits. */
  isParked: boolean
  /** The branch a split branch came from; null otherwise. */
  splitFrom: string | null
  /** The newest PR from the branch, in any state; null on the default branch or with none. */
  pr: GitPr | null
  warnings: string[]
}

declare module 'claude-code' {
  interface PluginState {
    git: {
      repos: Shaped<GitRepo[]>
      busy: string
      problem: string
      expanded: string[]
    }
  }
}
