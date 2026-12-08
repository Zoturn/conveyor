// Plain JS on purpose: a .ts config would need ts-node as an extra dependency,
// and this package has no path aliases or Nest runtime to configure.
/** @type {import('jest').Config} */
module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  // A glob rather than testRegex: the same intent without escaping dots.
  testMatch: ['<rootDir>/src/**/*.spec.ts'],
  transform: {
    // The build tsconfig leaves the spec files out, so ts-jest needs the test
    // config to see them as part of a project at all - without it the jest
    // globals are not in scope and every spec fails to compile.
    '^.+[.](t|j)s$': ['ts-jest', { tsconfig: 'tsconfig.spec.json' }],
  },
  collectCoverageFrom: ['src/**/*.(t|j)s', '!src/**/*.spec.ts'],
  coverageDirectory: './coverage',
  testEnvironment: 'node',
};
