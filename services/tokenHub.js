// Tencent TokenHub via SillyTavern's authenticated OpenAI-compatible backend.
const base = 'https://tokenhub.tencentmaas.com/v1';

export function isTokenHub(url) {
    return /^https:\/\/tokenhub\.tencentmaas\.com\/v1(?:\/chat\/completions)?\/?$/i.test(String(url).trim());
}

function failure(data, status, key) {
    const reason = data?.error?.message || data?.message || data?.error?.code;
    const message = typeof reason === 'string' ? reason.replaceAll(key, '[密钥]').slice(0,240) : '请检查密钥、模型权限和额度';
    return new Error('TokenHub 请求失败 ('+status+') '+message);
}

export async function tokenHubRequest(key, body = null) {
    key = key?.trim();
    if (!key || /[\r\n]/.test(key)) throw Error('请检查 TokenHub API Key。');
    const ctx = globalThis.SillyTavern?.getContext?.();
    if (!ctx?.getRequestHeaders) throw Error('当前酒馆缺少请求接口，请检查版本。');
    const route = body ? 'generate' : 'status';
    const response = await fetch('/api/backends/chat-completions/'+route, {
        method:'POST', headers:ctx.getRequestHeaders(), redirect:'error',
        body:JSON.stringify({
            ...body, chat_completion_source:'custom', custom_url:base,
            custom_include_headers:JSON.stringify({Authorization:'Bearer '+key}),
        }),
    });
    if (!response.ok) throw failure(await response.json().catch(()=>null),response.status,key);
    return response;
}

export async function callTokenHub(config, messages, onText) {
    const key = config.api_key.trim();
    const model = config.model_name.trim();
    if (!model) throw Error('请填写腾讯模型 ID，例如 hy3。');
    const stream = typeof onText === 'function';
    const extra = config.disable_thinking ? {thinking:{type:'disabled'}} : {};
    const response = await tokenHubRequest(key, {
        model, messages, stream, temperature:config.temperature, max_tokens:config.max_tokens,
        custom_include_body:JSON.stringify(extra),
    });
    let text = '';
    function consume(data, partial) {
        if (data?.error || !data?.choices) throw failure(data,response.status,key);
        const choice = data.choices[0];
        if (!choice) return;
        if (choice.finish_reason === 'length' || choice.finish_reason === 'content_filter') {
            throw Error('TokenHub 输出被截断，已停止填表。');
        }
        const content = (partial ? choice.delta : choice.message)?.content;
        if (typeof content === 'string' && content) {
            text += content;
            if (stream) onText(content);
        }
    }
    if (!stream || response.headers.get('content-type')?.includes('application/json')) {
        consume(await response.json(),false);
    } else {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '', finished = false;
        try {
            while (!finished) {
                const {done,value} = await reader.read();
                buffer += decoder.decode(value,{stream:!done});
                const lines = buffer.split('\n');
                buffer = done ? '' : lines.pop();
                for (const line of lines) {
                    const data = line.trim();
                    if (!data.startsWith('data:')) continue;
                    const payload = data.slice(5).trim();
                    if (!payload) continue;
                    if (payload === '[DONE]') { finished=true; break; }
                    let part;
                    try { part=JSON.parse(payload); }
                    catch { throw Error('TokenHub 流式数据格式异常，已停止填表。'); }
                    consume(part,true);
                    if (part.choices?.[0]?.finish_reason === 'stop') finished=true;
                }
                if (done) break;
            }
        } finally { await reader.cancel().catch(()=>{}); }
        if (!finished) throw Error('TokenHub 响应中断，已停止填表。');
    }
    if (!text.trim()) throw Error('TokenHub 未返回正文，请检查模型配置或勾选“无需思考”。');
    return text.trim();
}
