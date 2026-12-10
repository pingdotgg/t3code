const formatStars = (stars: number) =>
  stars < 1000 ? String(stars) : `${Math.floor(stars / 1000)}k+`;

// Runs at build time, so each deploy picks up the current count.
// Release builds pass T3CODE_GITHUB_STARS because Vercel's shared IPs get rate limited.
async function fetchGithubStars(): Promise<string> {
  const releaseStars = Number(process.env.T3CODE_GITHUB_STARS);
  if (Number.isInteger(releaseStars) && releaseStars > 0) return formatStars(releaseStars);
  const token = process.env.GITHUB_TOKEN;
  try {
    const response = await fetch("https://api.github.com/repos/pingdotgg/t3code", {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error(`GitHub API responded ${response.status}`);
    const { stargazers_count: stars } = (await response.json()) as { stargazers_count: number };
    return formatStars(stars);
  } catch (error) {
    // A deploy must not ship a made-up count; offline dev should still render.
    if (import.meta.env.PROD) throw new Error("Could not fetch GitHub stars", { cause: error });
    console.warn("Could not fetch GitHub stars", error);
    return "?";
  }
}

export const MARKETING_STATS = {
  githubStars: await fetchGithubStars(),
  users: "500,000",
} as const;
