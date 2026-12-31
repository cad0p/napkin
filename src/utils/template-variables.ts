/**
 * The template variables napkin resolves: {{title}}, {{date}}, {{time}}.
 *
 * One definition for both surfaces that resolve them (\`template read
 * --resolve\`/\`template insert\` and \`napkin land\`'s create/daily templates):
 * two copies drift, and a land that resolved differently from an insert
 * would write a note nobody asked for.
 */
export function resolveTemplateVariables(
  content: string,
  title: string,
  date: Date,
): string {
  const dateStr = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const timeStr = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return content
    .replace(/\{\{date\}\}/g, dateStr)
    .replace(/\{\{time\}\}/g, timeStr)
    .replace(/\{\{title\}\}/g, () => title);
}
