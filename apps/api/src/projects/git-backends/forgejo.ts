import { seedRepoViaGitPush } from './seed';
import type { GitConnectionRef, GitHostBackend, GitScope, ProvisionInput, ProvisionedRepo, SeedFile, UpstreamGit } from './types';

function baseUrl(): string { return (process.env.FORGEJO_URL || '').replace(/\/+$/, ''); }
function token(): string { return process.env.FORGEJO_TOKEN || ''; }
function owner(): string { return process.env.FORGEJO_OWNER || 'kortix-admin'; }
function authHeaders(): Record<string,string> { return { Authorization: `token ${token()}`, 'Content-Type': 'application/json' }; }
function basic(tokenValue: string): Record<string,string> {
  return { Authorization: `Basic ${Buffer.from(`${owner()}:${tokenValue}`).toString('base64')}` };
}
async function api(path: string, init: RequestInit = {}): Promise<any> {
  const r = await fetch(`${baseUrl()}${path}`, { ...init, headers: { ...authHeaders(), ...(init.headers as Record<string,string> || {}) } });
  if (r.status === 204) return null;
  const text = await r.text();
  if (!r.ok) throw new Error(`Forgejo HTTP ${r.status}: ${text.slice(0,500)}`);
  return text ? JSON.parse(text) : null;
}

export const forgejoBackend: GitHostBackend = {
  id: 'forgejo',
  async isConfigured() {
    if (!baseUrl() || !token()) return false;
    try { await api('/api/v1/user'); return true; } catch { return false; }
  },
  async createRepo(input: ProvisionInput): Promise<ProvisionedRepo> {
    const repo = await api('/api/v1/user/repos', { method: 'POST', body: JSON.stringify({
      name: input.slug, private: input.isPrivate, auto_init: false, default_branch: input.defaultBranch,
      description: 'Managed by Kortix local Forgejo backend',
    }) });
    return {
      provider: 'forgejo', upstreamUrl: repo.clone_url,
      externalRepoId: String(repo.id), repoOwner: repo.owner?.login || owner(), repoName: repo.name,
      installationId: null, credentialRef: 'forgejo', defaultBranch: repo.default_branch || input.defaultBranch,
      initialToken: token(),
    };
  },
  async deleteRepo(ref: GitConnectionRef) {
    if (ref.repoOwner && ref.repoName) await api(`/api/v1/repos/${encodeURIComponent(ref.repoOwner)}/${encodeURIComponent(ref.repoName)}`, { method: 'DELETE' });
  },
  buildUpstream(ref: GitConnectionRef, tokenValue: string | null, _scope: GitScope): UpstreamGit {
    // API-side git operations must use Forgejo's Docker-internal address.
    // `clone_url` is intentionally public/Tailscale-facing for clients, but
    // the API container cannot reliably authenticate against that host during
    // session branch creation and manifest reads.
    let url = ref.upstreamUrl;
    try {
      const parsed = new URL(url);
      const internal = baseUrl();
      if (internal) {
        const internalUrl = new URL(internal);
        parsed.protocol = internalUrl.protocol;
        parsed.host = internalUrl.host;
        url = parsed.toString();
      }
    } catch {
      // Preserve the stored upstream URL if it is not an absolute URL.
    }
    return { url, headers: tokenValue ? basic(tokenValue) : basic(token()) };
  },
  async seedFiles(ref: GitConnectionRef, tokenValue: string, files: SeedFile[], opts: { branch: string; message: string; baseFiles?: SeedFile[] }) {
    const u = new URL(ref.upstreamUrl); u.username = owner(); u.password = tokenValue || token();
    await seedRepoViaGitPush({ upstreamUrl: u.toString(), token: tokenValue || token(), files, branch: opts.branch, commitMessage: opts.message, baseFiles: opts.baseFiles });
  },
  async authedPushUrl(ref: GitConnectionRef) {
    const u = new URL(ref.upstreamUrl); u.username = owner(); u.password = token(); return u.toString();
  },
};
