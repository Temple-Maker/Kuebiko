// Resolve only complete arithmetic requests locally. Bare coordinates, map
// links and text mentioning a pin still go through the private location path.
export function numericSummary(input: string): string | undefined {
  if (input.length > 800) return;
  const match =
    /^(?:(?:please |(?:can|could|would) you )?(?:calculate|compute|find|give me|what is|what['’]s) )?(?:the )?(mean|average|median|sum|total|min(?:imum)?|max(?:imum)?) (?:of )?([+\-\d., ]+)[?!]?$/i.exec(
      input.trim(),
    );
  if (!match) return;
  const values = match[2]
    .replace(/\.$/, "")
    .trim()
    .split(/ *, *| +/);
  if (
    !values.length ||
    values.length > 100 ||
    !values.every((n) => /^[+-]?\d{1,8}(?:\.\d{1,6})?$/.test(n))
  )
    return;
  const numbers = values.map(Number).sort((a, b) => a - b);
  const n = numbers.length;
  const sum = numbers.reduce((s, v) => s + Math.round(v * 1e6), 0) / 1e6;
  const op = match[1].toLowerCase();
  const result =
    op === "median"
      ? (numbers[(n - 1) >> 1] + numbers[n >> 1]) / 2
      : op === "average" || op === "mean"
        ? sum / n
        : op.startsWith("min")
          ? numbers[0]
          : op.startsWith("max")
            ? numbers[n - 1]
            : sum;
  return `The ${op} is ${result.toLocaleString("en-US", { maximumFractionDigits: 8 })}.`;
}
