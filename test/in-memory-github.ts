import type { ExistingComment, GithubAdapter, PullRequestInfo, PullRequestTarget } from "../src/github.js";

/**
 * Adapter GitHub em memória para os testes de integração — mesma forma do
 * adapter real (`GithubAdapter`), mas com estado inspecionável.
 */

export interface StoredPr extends PullRequestInfo {
  diff: string;
}

export interface StoredComment {
  id: number;
  owner: string;
  repo: string;
  number: number;
  author: string;
  body: string;
}

export interface InMemoryState {
  /** `${owner}/${repo}#${number}` → PR. */
  pulls: Map<string, StoredPr>;
  /** `${owner}/${repo}@${ref}:${path}` → conteúdo. */
  files: Map<string, string>;
  comments: StoredComment[];
  botLogin: string;
  /** Nomes das chamadas feitas ao adapter, em ordem. */
  calls: string[];
}

export interface InMemoryGithub extends GithubAdapter {
  state: InMemoryState;
  /** Comentários do PR, na ordem em que foram criados. */
  commentsFor(target: PullRequestTarget): StoredComment[];
  pr(target: PullRequestTarget): StoredPr;
  setFile(owner: string, repo: string, ref: string, path: string, content: string | null): void;
}

export interface InMemoryInitial {
  pulls?: Array<{ owner: string; repo: string; pr: Omit<PullRequestInfo, "number"> & { number: number }; diff: string }>;
  /** `${owner}/${repo}@${ref}:${path}` → conteúdo. */
  files?: Record<string, string>;
  comments?: Array<{ owner: string; repo: string; number: number; author: string; body: string }>;
  botLogin?: string;
}

export function prKey(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}#${number}`;
}

export function fileKey(owner: string, repo: string, ref: string, path: string): string {
  return `${owner}/${repo}@${ref}:${path}`;
}

export function createInMemoryGithub(initial: InMemoryInitial = {}): InMemoryGithub {
  const state: InMemoryState = {
    pulls: new Map((initial.pulls ?? []).map((entry) => [prKey(entry.owner, entry.repo, entry.pr.number), { ...entry.pr, diff: entry.diff }])),
    files: new Map(Object.entries(initial.files ?? {})),
    comments: (initial.comments ?? []).map((comment, index) => ({ ...comment, id: index + 1 })),
    botLogin: initial.botLogin ?? "prpulse-bot[bot]",
    calls: [],
  };
  let nextCommentId = Math.max(0, ...state.comments.map((comment) => comment.id)) + 1;

  const pr = (target: PullRequestTarget): StoredPr => {
    const found = state.pulls.get(prKey(target.owner, target.repo, target.number));
    if (found === undefined) {
      throw new Error(`PR ${prKey(target.owner, target.repo, target.number)} não existe`);
    }
    return found;
  };

  return {
    state,

    pr,

    commentsFor(target) {
      return state.comments.filter(
        (comment) => comment.owner === target.owner && comment.repo === target.repo && comment.number === target.number,
      );
    },

    setFile(owner, repo, ref, path, content) {
      const key = fileKey(owner, repo, ref, path);
      if (content === null) {
        state.files.delete(key);
      } else {
        state.files.set(key, content);
      }
    },

    async getPullRequest(target) {
      state.calls.push("getPullRequest");
      const { diff: _diff, ...info } = pr(target);
      return info;
    },

    async getPullRequestDiff(target) {
      state.calls.push("getPullRequestDiff");
      return pr(target).diff;
    },

    async getFile(owner, repo, ref, path) {
      state.calls.push("getFile");
      return state.files.get(fileKey(owner, repo, ref, path)) ?? null;
    },

    async findBotComment(target, marker) {
      state.calls.push("findBotComment");
      const found = this.commentsFor(target).find(
        (comment) => comment.author === state.botLogin && comment.body.trimStart().startsWith(marker),
      );
      return found === undefined ? null : { id: found.id };
    },

    async createComment(target, body) {
      state.calls.push("createComment");
      const comment: StoredComment = {
        id: nextCommentId,
        owner: target.owner,
        repo: target.repo,
        number: target.number,
        author: state.botLogin,
        body,
      };
      nextCommentId += 1;
      state.comments.push(comment);
      const created: ExistingComment = { id: comment.id };
      return created;
    },

    async updateComment(owner, repo, commentId, body) {
      state.calls.push("updateComment");
      const comment = state.comments.find((candidate) => candidate.id === commentId && candidate.owner === owner && candidate.repo === repo);
      if (comment === undefined) {
        throw new Error(`Comentário ${commentId} não existe em ${owner}/${repo}`);
      }
      comment.body = body;
    },
  };
}
