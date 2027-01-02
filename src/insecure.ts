/** Only an explicit yes value may weaken certificate verification. */
export function insecureFromEnv(value: string | undefined, warn: (message: string) => void): boolean {
  const normalized = (value ?? "").replace(/^[ \t\r\n\v\f]+|[ \t\r\n\v\f]+$/g, "").toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (!["", "0", "false", "no", "off"].includes(normalized)) {
    warn("MCP_INSECURE accepts 1, true, yes, or on to skip TLS verification; unknown value ignored.");
  }
  return false;
}
