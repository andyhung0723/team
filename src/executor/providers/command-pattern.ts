interface WordNode {
  next: Map<string, WordNode>;
  /** 有一個放行的開頭剛好在這個詞結束，後面接什麼都算在放行範圍內。 */
  endsPrefix: boolean;
}

interface LetterNode {
  next: Map<string, LetterNode>;
  endsWord: boolean;
}

/**
 * 把「只放行這些指令開頭」反過來寫成一組樣式：不在放行範圍內的指令，至少會符合其中一條。
 *
 * 給「權限規則只有放行與拒絕兩種清單、拒絕優先」的 CLI 用。這類 CLI 對清單以外的指令是「問人」，
 * 而無人值守時問不到人，有的會整次執行直接結束。把清單以外的指令明確列成拒絕，
 * agent 拿到的就是一個錯誤，可以換個做法繼續。
 *
 * 樣式是空白分隔的逐詞正規表示式：第 n 段要完整符合指令的第 n 個詞，樣式比指令短時算開頭符合。
 * 每條樣式的形狀是「放行開頭的前幾個詞，照抄」加上「下一個詞，不是任何一個放行的選項」。
 * 正規表示式只用 RE2 也有的語法，沒有 lookahead，所以「不是這幾個詞」得逐字展開。
 *
 * 比放行的開頭還短的指令（放行「git diff」時單獨一個「git」）不會符合任何樣式。
 */
export function patternsForCommandsOutside(prefixes: readonly string[]): string[] {
  const root = newWordNode();
  for (const prefix of prefixes) {
    let node = root;
    for (const word of prefix.split(/\s+/).filter(Boolean)) {
      const next = node.next.get(word) ?? newWordNode();
      node.next.set(word, next);
      node = next;
    }
    node.endsPrefix = true;
  }
  return patternsBelow(root, []);
}

function patternsBelow(node: WordNode, wordsSoFar: string[]): string[] {
  if (node.endsPrefix) return [];

  const here = [...wordsSoFar.map(escapeLiteral), anyWordExcept([...node.next.keys()])].join(' ');
  const deeper = [...node.next].flatMap(([word, next]) =>
    patternsBelow(next, [...wordsSoFar, word]),
  );
  return [here, ...deeper];
}

/** 一個完整符合「任何不在名單上的詞」的正規表示式。 */
export function anyWordExcept(words: readonly string[]): string {
  const root = newLetterNode();
  for (const word of words) {
    let node = root;
    for (const letter of word) {
      const next = node.next.get(letter) ?? newLetterNode();
      node.next.set(letter, next);
      node = next;
    }
    node.endsWord = true;
  }
  return divergingFrom(root);
}

function divergingFrom(node: LetterNode): string {
  const expected = [...node.next.keys()];
  const alternatives = [...node.next].map(
    ([letter, next]) => `${escapeLiteral(letter)}${divergingFrom(next)}`,
  );
  // 下一個字不是名單上任何一個詞會接的字
  alternatives.push(expected.length > 0 ? `[^${expected.map(escapeInClass).join('')}].*` : '.+');
  // 詞在這裡就結束了，而名單上沒有這麼短的詞
  if (!node.endsWord) alternatives.push('');

  return `(${alternatives.join('|')})`;
}

function newWordNode(): WordNode {
  return { next: new Map(), endsPrefix: false };
}

function newLetterNode(): LetterNode {
  return { next: new Map(), endsWord: false };
}

function escapeLiteral(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

function escapeInClass(letter: string): string {
  return /[\\\]^-]/.test(letter) ? `\\${letter}` : letter;
}
