// On-demand provider. Only public descriptions issued by this catalog are eligible.
export function createMarketTranslator(request) {
  const descriptions = new Set();
  const cache = new Map();
  function remember(text) {
    if (!text) return;
    descriptions.add(text);
    if (descriptions.size > 2500) {
      const first = descriptions.values().next().value;
      descriptions.delete(first);
      cache.delete(first);
    }
  }
  async function translate(text) {
    if (!descriptions.has(text)) throw Error('只能翻译市场提供的公开简介');
    if (!/[a-z]/i.test(text)) return text;
    if (cache.has(text)) return cache.get(text);
    const chunks = [];
    let part = '';
    for (const word of text.match(/\S+\s*|\s+/gu) ?? []) {
      if (Buffer.byteLength(word) > 490) throw Error('简介含过长的单词');
      if (Buffer.byteLength(part + word) > 490) { chunks.push(part); part = ''; }
      part += word;
    }
    if (part) chunks.push(part);
    const result = [];
    for (const q of chunks) {
      const url = new URL('https://api.mymemory.translated.net/get');
      url.search = new URLSearchParams({ q, langpair: 'en|zh-CN' });
      const data = await request(url);
      const value = data.responseData?.translatedText;
      if (data.quotaFinished || Number(data.responseStatus) !== 200 || !value || typeof value !== 'string') {
        throw Error('翻译服务暂不可用，请稍后重试');
      }
      result.push(value);
    }
    cache.set(text, result.join(''));
    return cache.get(text);
  }
  return {
    remember,
    async run({ texts }) {
      if (!Array.isArray(texts) || texts.length !== 1) throw Error('请选择一条插件简介');
      return [await translate(texts[0])];
    },
  };
}
