import { Octokit, RequestError } from "octokit";

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface PullRequestTarget {
  owner: string;
  repo: string;
  number: number;
}

export interface PullRequestInfo {
  number: number;
  title: string;
  /** Login do autor; vazio quando a conta foi removida. */
  author: string;
  state: "open" | "closed";
  /** Branch de destino (ex.: `main`) — é de lá que o `prpulse.yml` é lido. */
  baseRef: string;
  headSha: string;
  additions: number;
  deletions: number;
  changedFiles: number;
}

export interface ExistingComment {
  id: number;
}

/**
 * Tudo o que o serviço faz na API do GitHub. A implementação real fala via
 * Octokit; os testes injetam uma versão em memória com a mesma forma.
 */
export interface GithubAdapter {
  getPullRequest(target: PullRequestTarget): Promise<PullRequestInfo>;
  /** Diff unificado do PR (`Accept: application/vnd.github.diff`). */
  getPullRequestDiff(target: PullRequestTarget): Promise<string>;
  /** Conteúdo do arquivo no ref dado, ou `null` se não existe. */
  getFile(owner: string, repo: string, ref: string, path: string): Promise<string | null>;
  /** Comentário do próprio bot (autor = token) que começa com o marcador. */
  findBotComment(target: PullRequestTarget, marker: string): Promise<ExistingComment | null>;
  createComment(target: PullRequestTarget, body: string): Promise<ExistingComment>;
  updateComment(owner: string, repo: string, commentId: number, body: string): Promise<void>;
}

export const DIFF_ACCEPT_HEADER = "application/vnd.github.diff";
export const DEFAULT_GITHUB_TIMEOUT_MS = 30_000;

export interface OctokitAdapterOptions {
  token: string;
  /** Injetável para testar sem rede. */
  fetch?: typeof fetch;
  timeoutMs?: number;
  log?: Logger;
}

type FetchLike = typeof globalThis.fetch;

function withTimeout(fetchImpl: FetchLike, timeoutMs: number): FetchLike {
  return (input, init) => {
    if (init?.signal) {
      return fetchImpl(input, init);
    }
    return fetchImpl(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** GitHub devolve o diff como texto; qualquer outra coisa é erro, não um diff vazio. */
function expectText(data: unknown): string {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data);
  }
  throw new Error(`GitHub devolveu um diff em formato inesperado (${typeof data}).`);
}

/** Adapter real: Octokit (SDK oficial) com token fine-grained. */
export function createOctokitAdapter(options: OctokitAdapterOptions): GithubAdapter {
  const fetchImpl = withTimeout(options.fetch ?? globalThis.fetch, options.timeoutMs ?? DEFAULT_GITHUB_TIMEOUT_MS);
  const log = options.log;
  const octokit = new Octokit({
    auth: options.token,
    request: { fetch: fetchImpl },
    log: {
      debug: () => undefined,
      info: (message: string) => log?.info(message),
      warn: (message: string) => log?.warn(message),
      error: (message: string) => log?.error(message),
    },
  });

  let login: Promise<string> | null = null;
  const authenticatedLogin = (): Promise<string> => {
    login ??= octokit
      .request("GET /user")
      .then(({ data }) => data.login)
      .catch((error: unknown) => {
        login = null;
        throw error;
      });
    return login;
  };

  return {
    async getPullRequest(target) {
      const { data } = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
        owner: target.owner,
        repo: target.repo,
        pull_number: target.number,
      });
      return {
        number: data.number,
        title: data.title ?? "",
        author: data.user?.login ?? "",
        state: data.state === "closed" ? "closed" : "open",
        baseRef: data.base?.ref ?? "",
        headSha: data.head?.sha ?? "",
        additions: data.additions ?? 0,
        deletions: data.deletions ?? 0,
        changedFiles: data.changed_files ?? 0,
      };
    },

    async getPullRequestDiff(target) {
      const { data } = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
        owner: target.owner,
        repo: target.repo,
        pull_number: target.number,
        headers: { accept: DIFF_ACCEPT_HEADER },
      });
      return expectText(data);
    },

    async getFile(owner, repo, ref, path) {
      try {
        const { data } = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
          owner,
          repo,
          path,
          ref,
        });
        if (Array.isArray(data) || !isRecord(data) || data["type"] !== "file") {
          return null;
        }
        const content = typeof data["content"] === "string" ? data["content"] : "";
        return Buffer.from(content, "base64").toString("utf8");
      } catch (error) {
        if (error instanceof RequestError && error.status === 404) {
          return null;
        }
        throw error;
      }
    },

    async findBotComment(target, marker) {
      const me = await authenticatedLogin();
      const pages = octokit.paginate.iterator(octokit.rest.issues.listComments, {
        owner: target.owner,
        repo: target.repo,
        issue_number: target.number,
        per_page: 100,
      });
      for await (const page of pages) {
        for (const comment of page.data) {
          if (comment.user?.login === me && comment.body?.trimStart().startsWith(marker)) {
            return { id: Number(comment.id) };
          }
        }
      }
      return null;
    },

    async createComment(target, body) {
      const { data } = await octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
        owner: target.owner,
        repo: target.repo,
        issue_number: target.number,
        body,
      });
      return { id: Number(data.id) };
    },

    async updateComment(owner, repo, commentId, body) {
      await octokit.request("PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}", {
        owner,
        repo,
        comment_id: commentId,
        body,
      });
    },
  };
}
