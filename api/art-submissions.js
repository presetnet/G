export default async function artSubmissions(req,res) {
  if (req.method !== "GET") return res.status(405).json({error:"Use GET."});
  try {
    const response = await fetch("https://www.trix.market/api/posts?limit=48",{signal:AbortSignal.timeout(8000)});
    if (!response.ok) throw Error();
    const {posts} = await response.json();
    if (!Array.isArray(posts)) throw Error();

    const byPost = new Map();
    for (const post of posts) {
      const at = Date.parse(post?.createdAt);
      if (!post?.id || post.blocked || !post.txSignature?.startsWith("meme:") ||
          !/^https:\/\//i.test(post.imageUrl || "") || !Number.isFinite(at) || at > Date.now()) continue;
      byPost.set(post.id,{
        id:post.id,at,image:post.imageUrl,creator:post.username || null,
        coin:post.memeCoinSymbol || null,
      });
    }
    const submissions = [...byPost.values()].sort((a,b) => b.at-a.at);
    res.setHeader("Cache-Control","public, s-maxage=30");
    return res.json({submissions,checkedAt:new Date().toISOString()});
  } catch {
    return res.status(502).json({error:"TRIX art submissions unavailable."});
  }
}
