const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export default async function cardGuide(req,res) {
  if (req.method !== "GET") return res.status(405).json({error:"Use GET"});
  const id = req.query?.id;
  if (typeof id !== "string" || !uuid.test(id)) return res.status(400).json({error:"Invalid card ID"});
  try {
    const response = await fetch(`https://www.trix.market/api/mkt/rips/${id}`,{signal:AbortSignal.timeout(8000)});
    if (response.status === 404) return res.status(404).json({error:"Card not found"});
    if (!response.ok) throw Error();
    const d = await response.json();
    if (d.id !== id || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(d.cardMint || "")) throw Error();
    res.setHeader("Cache-Control","public, s-maxage=300");
    return res.json({ripId:id,mint:d.cardMint,symbol:d.meme?.coin?.symbol,tier:d.pack?.level,
      rarity:d.rarity,points:d.cardPoints,artist:d.meme?.creatorUsername,claimedAt:d.claimedAt,checkedAt:new Date().toISOString()});
  } catch {
    return res.status(502).json({error:"Unable to verify TRIX card"});
  }
}
