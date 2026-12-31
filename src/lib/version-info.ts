export type VersionInfo = {
  repository: string;
  checkedAt: string;
  installed: { commit: string | null; label: string; committedAt: string | null };
  latest: { tag: string; url: string; publishedAt: string } | null;
  update: { state: "up-to-date" | "available" | "newer" | "diverged" | "unknown"; aheadBy: number; behindBy: number; files: { name: string; status: string }[] };
  error?: string;
};

type Compare = { status: string; ahead_by: number; behind_by: number; files?: { filename: string; status: string }[]; base_commit?: { commit?: { committer?: { date?: string } } } };

const CACHE_MS = 10 * 60_000;
let cache: { at: number; repository: string; commit: string | null; data: VersionInfo } | null = null;

export function repository() {
  const repo = process.env.VYNMESH_GITHUB_REPOSITORY ?? "vynops/VynMesh";
  return /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : "vynops/VynMesh";
}

export function installedCommit() {
  const commit = process.env.VYNMESH_BUILD_COMMIT;
  return commit && /^[a-f0-9]{40}$/.test(commit) ? commit : null;
}

/** Turns the GitHub compare of installed...latest into a describe-style label and update state. */
export function summarize(commit: string | null, exactTag: string | null, latestTag: string | null, compare: Compare | null): Pick<VersionInfo, "installed" | "update"> {
  const short = commit ? commit.slice(0, 7) : "unknown build";
  const files = (compare?.files ?? []).map((file) => ({ name: file.filename, status: file.status }));
  const committedAt = compare?.base_commit?.commit?.committer?.date ?? null;
  if (!compare || !latestTag) return { installed: { commit, label: exactTag ?? short, committedAt }, update: { state: "unknown", aheadBy: 0, behindBy: 0, files: [] } };
  const { ahead_by: aheadBy, behind_by: behindBy } = compare;
  const label = exactTag ?? (compare.status === "behind" ? `${latestTag}-${behindBy}-g${short}` : short);
  const state = compare.status === "identical" ? "up-to-date" : compare.status === "ahead" ? "available" : compare.status === "behind" ? "newer" : "diverged";
  return { installed: { commit, label, committedAt }, update: { state, aheadBy, behindBy, files: state === "available" || state === "diverged" ? files : [] } };
}

async function github<T>(path: string): Promise<T | null> {
  const response = await fetch(`https://api.github.com/repos/${repository()}${path}`, {
    headers: { Accept: "application/vnd.github+json", ...(process.env.VYNMESH_RELEASE_TOKEN ? { Authorization: `Bearer ${process.env.VYNMESH_RELEASE_TOKEN}` } : {}) },
    signal: AbortSignal.timeout(15000),
    cache: "no-store",
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(response.status === 403 || response.status === 429 ? "GitHub rate limit reached. Try again later." : `GitHub returned HTTP ${response.status}.`);
  return await response.json() as T;
}

export async function versionInfo(force = false): Promise<VersionInfo> {
  const repo = repository();
  const commit = installedCommit();
  if (!force && cache && cache.repository === repo && cache.commit === commit && Date.now() - cache.at < CACHE_MS) return cache.data;
  const checkedAt = new Date().toISOString();
  try {
    const release = await github<{ tag_name: string; html_url: string; published_at: string }>("/releases/latest");
    const latest = release ? { tag: release.tag_name, url: release.html_url, publishedAt: release.published_at } : null;
    const tags = commit ? await github<{ name: string; commit: { sha: string } }[]>("/tags?per_page=100") : null;
    const exactTag = tags?.find((tag) => tag.commit.sha === commit)?.name ?? null;
    const compare = commit && latest ? await github<Compare>(`/compare/${commit}...${encodeURIComponent(latest.tag)}`) : null;
    const data: VersionInfo = { repository: repo, checkedAt, latest, ...summarize(commit, exactTag, latest?.tag ?? null, compare) };
    if (!latest) data.error = "No published release was found on GitHub.";
    else if (commit && !compare) data.error = "This installation's commit is not on GitHub, so it cannot be compared.";
    cache = { at: Date.now(), repository: repo, commit, data };
    return data;
  } catch (error) {
    return { repository: repo, checkedAt, latest: null, ...summarize(commit, null, null, null), error: error instanceof Error ? error.message : "Could not reach GitHub." };
  }
}
