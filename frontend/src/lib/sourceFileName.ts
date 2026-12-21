/** An upload's file name as the requestor had it, without the id the server stores in front of it. */
export const sourceFileName = (ref: string) => ref.replace(/^[0-9a-f-]{36}-/, "");
