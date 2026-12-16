export default async function creatorActivity(req,res) {
  if (req.method !== "GET") return res.status(405).json({error:"Use GET."});
  const id = req.query?.id;
  if (typeof id !== "string" || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)) {
    return res.status(400).json({error:"Invalid creator ID."});
  }
  try {
    const response = await fetch(`https://www.trix.market/api/meme-image/user/${id}`,{signal:AbortSignal.timeout(12000)});
    if (!response.ok) throw Error();
    const records = await response.json();
    if (!Array.isArray(records)) throw Error();
    const end = Date.now();
    const day = 86400000;
    const windowDays = 30;
    const cutoff = Math.floor(end/day)*day-(windowDays-1)*day;
    const entries = new Map();
    for (const r of records) {
      const at = Date.parse(r?.createdAt);
      if (r?.userId === id && typeof r.id === "string" && r.id && !r.hidden && r.modality === "image" &&
          /^(https:\/\/|\/uploads\/)/i.test(r.imageUrl || "") && Number.isFinite(at) && at <= end) {
        const image = r.imageUrl.startsWith("/") ? `https://www.trix.market${r.imageUrl}` : r.imageUrl;
        entries.set(r.id,[r.id,id,at,image,r.postId || null,r.tokenMint || null,r.generator || null]);
      }
    }
    res.setHeader("Cache-Control","public, s-maxage=60");
    const recent = [...entries.values()].filter(row => row[2] >= cutoff);
    return res.json({checkedAt:new Date(end).toISOString(),windowDays,calendarDays:true,
      publicFeedTotal:entries.size,timestamps:recent.map(row => row[2]),
      entries:req.query?.images === "1" ? recent : undefined});
  } catch {
    return res.status(502).json({error:"Creator feed unavailable."});
  }
}
