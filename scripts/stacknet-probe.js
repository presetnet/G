// Run locally with STACKNET_API_KEY in the environment. Only --stream submits
// one potentially billable request. Never print response content or credentials.
const base = "https://stacknet.magma-rpc.com";
const key = process.env.STACKNET_API_KEY?.trim();
const headers = key ? { Authorization: `Bearer ${key}` } : {};

async function probe(path, init = {}) {
  const start = performance.now();
  const response = await fetch(base + path, {
    ...init, headers: {...headers,...init.headers}, redirect:"error",
    signal:AbortSignal.timeout(60000),
  });
  const elapsed = () => Math.round(performance.now()-start);
  console.log(path, {status:response.status, headersMs:elapsed()});
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  if (!init.body) {
    const {network} = await response.json();
    const fields = ["totalGpus","totalNodes","availableNodes","totalVramGb","availableVramGb","averageLoad"];
    const values = Object.fromEntries(fields.filter(k => Number.isFinite(network?.[k])).map(k => [k,network[k]]));
    console.log(Object.keys(values).length ? values : "No numeric hardware readings returned.");
    return;
  }
  let pending = "", first = null, last = null, tokens = null, done = false;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split(/\r?\n/);
    pending = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") { done = true; break; }
      if (!data) continue;
      const part = JSON.parse(data);
      if (part.error) throw Error("Stream error");
      if (part.choices?.[0]?.delta?.content) {
        last = elapsed();
        first ??= last;
      }
      if (Number.isFinite(part.usage?.completion_tokens)) tokens = part.usage.completion_tokens;
    }
    if (done) break;
  }
  const duration = elapsed();
  console.log({finished:done, firstTextMs:first, lastTextMs:last, durationMs:duration,
    completionTokens:tokens, endToEndTokensPerSecond:done && tokens && duration ? +(1000*tokens/duration).toFixed(2) : null});
}

console.log(key ? "Credential supplied" : "Public access only");
await probe("/network/summary").catch(() => console.error("Network summary unavailable."));
if (process.argv.includes("--stream")) {
  if (!key) throw Error("Set STACKNET_API_KEY locally before running --stream.");
  await probe("/v1/chat/completions", {
    method:"POST", headers:{"Content-Type":"application/json"},
    body:JSON.stringify({model:"magma",stream:true,stream_options:{include_usage:true},
      max_tokens:64,messages:[{role:"user",content:"Count from 1 to 20 using only space-separated digits."}]}),
  }).catch(() => { console.error("Streaming probe failed."); process.exitCode = 1; });
}
