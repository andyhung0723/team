/** 印給人貼上執行的指令，路徑裡的 $、反引號和引號都要原樣留著。 */
export const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
