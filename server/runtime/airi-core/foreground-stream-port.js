function createForegroundStreamPort() {
  let current = null;
  return {
    patch(message) {
      current = { ...(current || {}), ...structuredClone(message) };
      return structuredClone(current);
    },
    reset() {
      current = null;
    },
    snapshot() {
      return current ? structuredClone(current) : null;
    },
  };
}

module.exports = { createForegroundStreamPort };
