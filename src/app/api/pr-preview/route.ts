import { NextRequest, NextResponse } from "next/server";

export async function GET(req: NextRequest) {
  const repo = (req.nextUrl.searchParams.get("repo") || "genlayerlabs/genlayer-project-boilerplate").trim();
  const pr = (req.nextUrl.searchParams.get("pr") || "115").trim();
  if (!/^[A-Za-z0-9_.\-]+\/[A-Za-z0-9_.\-]+$/.test(repo) || !/^\d+$/.test(pr)) {
    return NextResponse.json({ error: "Invalid repo or PR number" }, { status: 400 });
  }
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/pulls/${pr}`, {
      headers: { "User-Agent": "prmergepool-genlayer/1.0", Accept: "application/vnd.github+json" },
      next: { revalidate: 30 },
    });
    if (!res.ok) {
      return NextResponse.json({ error: `GitHub API returned HTTP ${res.status}` }, { status: res.status });
    }
    const data = await res.json();
    const body = String(data.body || "");
    const tagMatch = body.match(/genlayer-payout\s*:\s*(0x[0-9a-fA-F]{40})/i);
    return NextResponse.json({
      repo: data.base?.repo?.full_name || repo,
      number: data.number,
      title: data.title,
      state: data.state,
      merged: Boolean(data.merged),
      merged_at: data.merged_at,
      merge_commit_sha: data.merge_commit_sha,
      author: data.user?.login || "",
      html_url: data.html_url,
      declared_payout: tagMatch ? tagMatch[1] : null,
    });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Fetch error" }, { status: 500 });
  }
}
