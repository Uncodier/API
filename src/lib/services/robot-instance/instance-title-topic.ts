// Conversation titles may appear in lists outside the conversation. Only return
// fixed labels here, never a substring of a prompt, attachment or tool result.
const topics: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:spanish|español)\b/i, 'Spanish'], [/\b(?:english|inglés)\b/i, 'English'],
  [/\bmarketing\b/i, 'Marketing'], [/\b(?:soporte|support)\b/i, 'Support'],
  [/\b(?:leads?|prospectos?)\b/i, 'Lead'], [/\b(?:chat|conversación)\b/i, 'Chat'],
  [/\b(?:crecimiento|growth)\b/i, 'Growth'], [/\b(?:awareness|conciencia)\b/i, 'Awareness'],
  [/\b(?:contactos?|contacts?)\b/i, 'Contact'], [/\b(?:ventas|sales)\b/i, 'Sales'],
  [/\b(?:contenidos?|content)\b/i, 'Content'], [/\b(?:automatización|automation)\b/i, 'Automation'],
];

export function instanceTitleTopic(message: string): string {
  return topics.filter(([pattern]) => pattern.test(message)).slice(0, 4).map(([, label]) => label).join(' ');
}