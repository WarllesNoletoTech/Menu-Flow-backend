export const whatsappTextLimit = 4096;

// Keep the full text in the inbox and send sequential parts of the same durable message.
export function splitWhatsappText(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > whatsappTextLimit) {
    const nearbyBreak = Math.max(rest.lastIndexOf('\n', whatsappTextLimit - 1), rest.lastIndexOf(' ', whatsappTextLimit - 1));
    let end = nearbyBreak >= whatsappTextLimit * 0.75 ? nearbyBreak + 1 : whatsappTextLimit;
    if (rest.charCodeAt(end - 1) >= 0xd800 && rest.charCodeAt(end - 1) <= 0xdbff) end--;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  parts.push(rest);
  return parts;
}
