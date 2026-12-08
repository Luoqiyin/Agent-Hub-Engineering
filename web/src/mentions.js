/**
 * 从正文里找出点名了哪些成员。
 *
 * 只认「@名字」后面接的是边界：名字以英文字母或数字结尾时，后面不能紧跟英文字母、数字或下划线，
 * 所以「@Claude2」不会被当成点名 Claude。同一位置能对上多个名字时取最长的，
 * 群里同时有 Claude 与 Claude2 时「@Claude2」只点名 Claude2。中文名后面直接接话（「@深白你好」）仍算点名。
 *
 * @param {string} text
 * @param {Array<{member_id: string, display_name: string}>} agents
 * @returns {string[]} 按首次出现顺序、不重复的 member_id
 */
export function extractMentionedIds(text, agents) {
  const source = String(text || '');
  const named = (agents || [])
    .filter((agent) => agent && agent.display_name)
    .sort((a, b) => b.display_name.length - a.display_name.length);
  const matched = [];
  for (let at = source.indexOf('@'); at !== -1; at = source.indexOf('@', at + 1)) {
    const rest = source.slice(at + 1);
    const hit = named.find((agent) => rest.startsWith(agent.display_name) && boundaryAfter(agent.display_name, rest));
    if (hit && !matched.includes(hit.member_id)) matched.push(hit.member_id);
  }
  return matched;
}

const ASCII_WORD = /[A-Za-z0-9_]/;

function boundaryAfter(name, rest) {
  const next = rest.charAt(name.length);
  if (!next) return true;
  return !(ASCII_WORD.test(name.charAt(name.length - 1)) && ASCII_WORD.test(next));
}
