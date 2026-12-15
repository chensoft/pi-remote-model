export const piDriver = {
  id: 'pi',
  label: 'Pi (pi)',
  rebuildOnToolChange: false,
  auth: null,
  versionCacheKey() {
    return undefined;
  },
  prepareSystemInstructions(_message, system) {
    return { system };
  },
  async promptProfile(_ui, host) {
    return { host, driver: 'pi', command: 'pi', args: [] };
  },
};
