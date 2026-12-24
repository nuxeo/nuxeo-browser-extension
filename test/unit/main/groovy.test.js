/*
 * Groovy script templates (src/main/groovy). ServerConnector.executeScript() looks
 * a template up by name in the index, calls it with its parameters and runs the
 * returned text on the server with the RunInputScript operation. The JSON that the
 * script prints is what the extension reads back, so the output fields matter.
 *
 * There is no Groovy runtime here: the tests read the script text statement by
 * statement (trimmed, whitespace runs collapsed, trailing // comments dropped).
 * Interpolated values are only checked with benign, realistic inputs: how hostile
 * input is handled may legitimately change with a security fix.
 */
import { describe, expect, it } from 'vitest';

import scripts from '../../../src/main/groovy';
import connectLocation from '../../../src/main/groovy/connect-location';
import connectRegistration from '../../../src/main/groovy/connect-registration';
import developedStudioProjects from '../../../src/main/groovy/developed-studio-projects';
import installedAddons from '../../../src/main/groovy/installed-addons';
import registerDevelopedStudioProject from '../../../src/main/groovy/register-developed-studio-project';

const LOGIN = 'jdoe';
const TOKEN = 'a1b2c3d4e5f6';
const PROJECT = 'my-project';
const CLID = '0123456789abcdef--fedcba9876543210';

/** The statements of a script: trimmed lines without trailing // comments, whitespace runs collapsed. */
const statementsOf = (script) => script.split('\n')
  .map((line) => line.replace(/(^|\s)\/\/.*$/, '').trim().replace(/\s+/g, ' '))
  .filter((line) => line.length > 0);

const importsOf = (script) => statementsOf(script)
  .filter((line) => line.startsWith('import '))
  .map((line) => line.slice('import '.length));

const lastStatementOf = (script) => statementsOf(script).pop();

/** The statements that declare the variable `name`, with a type or with def. */
const declarationsOf = (script, name) => statementsOf(script)
  .filter((line) => new RegExp(`^[\\w.<>[\\], ]+ ${name} = `).test(line));

const statementsContaining = (script, text) => statementsOf(script).filter((line) => line.includes(text));

const openingsIn = (line) => (line.match(/[{[]/g) || []).length;
const closingsIn = (line) => (line.match(/[}\]]/g) || []).length;

/** The statements of the block that starts with the statement `opening`, up to its closing bracket. */
const blockOf = (script, opening) => {
  const statements = statementsOf(script);
  const start = statements.indexOf(opening);
  expect(start, `no statement '${opening}' in the script`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let end = start; end < statements.length; end += 1) {
    depth += openingsIn(statements[end]) - closingsIn(statements[end]);
    if (depth <= 0) return statements.slice(start, end + 1);
  }
  throw new Error(`the block '${opening}' is not closed`);
};

describe('groovy script index', () => {
  it('maps each script name to its template', () => {
    expect(scripts).toEqual({
      'connect-location': connectLocation,
      'connect-registration': connectRegistration,
      'developed-studio-projects': developedStudioProjects,
      'installed-addons': installedAddons,
      'register-developed-studio-project': registerDevelopedStudioProject,
    });
    expect(Object.keys(scripts)).toHaveLength(5);
  });
});

describe.each([
  {
    name: 'connect-location',
    imports: [
      'org.nuxeo.ecm.core.api.Blobs',
      'org.nuxeo.ecm.core.io.registry.MarshallerHelper',
      'org.nuxeo.ecm.core.io.registry.context.RenderingContext',
      'org.nuxeo.connect.connector.http.ConnectUrlConfig',
    ],
    output: 'output',
  },
  {
    name: 'connect-registration',
    imports: [
      'org.apache.commons.logging.Log',
      'org.apache.commons.logging.LogFactory',
      'org.nuxeo.ecm.core.api.Blobs',
      'org.nuxeo.ecm.core.io.registry.MarshallerHelper',
      'org.nuxeo.ecm.core.io.registry.context.RenderingContext',
      'org.nuxeo.connect.client.we.StudioSnapshotHelper',
      'org.nuxeo.connect.connector.CanNotReachConnectServer',
      'org.nuxeo.connect.connector.http.ConnectUrlConfig',
      'org.nuxeo.connect.data.SubscriptionStatus',
      'org.nuxeo.connect.data.SubscriptionStatusType',
      'org.nuxeo.connect.identity.LogicalInstanceIdentifier',
      'org.nuxeo.connect.packages.PackageManager',
      'org.nuxeo.connect.packages.dependencies.TargetPlatformFilterHelper',
      'org.nuxeo.connect.platform.PlatformId',
      'org.nuxeo.connect.registration.ConnectRegistrationService',
      'org.nuxeo.connect.update.Package',
      'org.nuxeo.connect.update.PackageDependency',
      'org.nuxeo.ecm.admin.runtime.PlatformVersionHelper',
      'org.nuxeo.runtime.api.Framework',
    ],
    output: 'output',
  },
  {
    name: 'developed-studio-projects',
    imports: [
      'org.nuxeo.ecm.core.api.Blobs',
      'org.nuxeo.ecm.core.io.registry.MarshallerHelper',
      'org.nuxeo.ecm.core.io.registry.context.RenderingContext',
      'org.apache.commons.logging.Log',
      'org.apache.commons.logging.LogFactory',
      'org.nuxeo.connect.client.we.StudioSnapshotHelper',
      'org.nuxeo.connect.packages.PackageManager',
      'org.nuxeo.connect.registration.RegistrationHelper',
      'org.nuxeo.connect.update.PackageType',
      'org.nuxeo.connect.update.Package',
      'org.nuxeo.runtime.api.Framework',
      'org.nuxeo.connect.data.ConnectProject',
    ],
    output: 'output',
  },
  {
    name: 'installed-addons',
    imports: [
      'org.nuxeo.ecm.core.api.Blobs',
      'org.nuxeo.ecm.core.io.registry.MarshallerHelper',
      'org.nuxeo.ecm.core.io.registry.context.RenderingContext',
      'org.nuxeo.connect.packages.PackageManager',
      'org.nuxeo.runtime.api.Framework',
    ],
    output: 'addons',
  },
  {
    name: 'register-developed-studio-project',
    imports: [
      'org.nuxeo.ecm.core.api.Blobs',
      'org.nuxeo.ecm.core.io.registry.MarshallerHelper',
      'org.nuxeo.ecm.core.io.registry.context.RenderingContext',
      'org.nuxeo.connect.connector.NuxeoClientInstanceType',
      'org.nuxeo.connect.identity.LogicalInstanceIdentifier',
      'org.nuxeo.connect.registration.RegistrationException',
      'org.nuxeo.connect.registration.RegistrationHelper',
      'org.nuxeo.connect.registration.ConnectRegistrationService',
      'org.nuxeo.runtime.api.Framework',
    ],
    output: 'clid',
  },
])('the $name template', ({ name, imports, output }) => {
  const script = scripts[name]();

  // The list is the current one, unused imports included: an import of a class
  // the server does not have fails the whole script. Groovy only accepts imports
  // before the other statements of a script.
  it('starts with its imports, and has no other import', () => {
    expect(new Set(statementsOf(script).slice(0, imports.length)))
      .toEqual(new Set(imports.map((className) => `import ${className}`)));
    expect(importsOf(script)).toHaveLength(imports.length);
  });

  // The value printed is pinned by the tests of each template below.
  it('prints a variable it declared once as JSON, as its last statement', () => {
    expect(lastStatementOf(script)).toBe(`println Blobs.createJSONBlobFromValue(${output}).getString()`);
    expect(declarationsOf(script, output)).toHaveLength(1);
  });
});

describe('the connect-location template', () => {
  it('reports the Connect base URL configured on the server', () => {
    expect(statementsOf(connectLocation())).toContain('def output = new URL(ConnectUrlConfig.getBaseUrl())');
  });

  it('gives the same script whatever parameters it is given', () => {
    expect(connectLocation(LOGIN, TOKEN)).toBe(connectLocation());
  });
});

describe('the connect-registration template', () => {
  const script = connectRegistration();

  it('reports the registration fields the extension reads', () => {
    expect(blockOf(script, 'def output = [')).toEqual([
      'def output = [',
      'nx: nxInstance.asString(),',
      'clid: clid,',
      'connectUrl: connectUrl,',
      'connectSubscription: connectSubscription,',
      'developmentMode: Framework.isDevModeSet(),',
      'match: isMatching(snapshotPackage, nxInstance),',
      'package: studioPackage,',
      ']',
    ]);
  });

  it('reads the CLID, the Connect URL, the subscription, the Studio snapshot and the platform from the server', () => {
    expect(statementsOf(script)).toEqual(expect.arrayContaining([
      'ConnectRegistrationService gateway = Framework.getService(ConnectRegistrationService.class)',
      'String connectUrl = ConnectUrlConfig.getBaseUrl()',
      'LogicalInstanceIdentifier clid = gateway.getCLID()',
      'SubscriptionStatus connectSubscription = connectSubscriptionOf(gateway)',
      'PackageManager packages = Framework.getService(PackageManager.class)',
      'Package snapshotPackage = StudioSnapshotHelper.getSnapshot(packages.listRemoteAssociatedStudioPackages())',
      'def nxInstance = PlatformVersionHelper.getPlatformId()',
      'def studioPackage = packageOf(snapshotPackage)',
    ]));
  });

  it('describes the Studio package by name, target platforms and dependencies, and reports none without a snapshot', () => {
    expect(blockOf(script, 'def packageOf(snapshotPackage) {')).toEqual([
      'def packageOf(snapshotPackage) {',
      'if (snapshotPackage == null) {',
      'return null',
      '}',
      'return [',
      'name: snapshotPackage.name,',
      'studioDistrib: snapshotPackage.targetPlatforms,',
      'deps: snapshotPackage.dependencies,',
      ']',
      '}',
    ]);
  });

  it('matches the Studio package when one of its target platforms is the platform of the server', () => {
    expect(blockOf(script, 'def isMatching(snapshotPackage, nxInstance) {')).toEqual([
      'def isMatching(snapshotPackage, nxInstance) {',
      'if (snapshotPackage == null) {',
      'return false',
      '}',
      'return snapshotPackage.targetPlatforms.any { it == nxInstance.asString() }',
      '}',
    ]);
  });

  it('reads the subscription from the Connect connector, and reports an unreachable one as UNKNOWN with its error', () => {
    // The popup warns about the registration when connectSubscription.errorMessage is set.
    expect(blockOf(script, 'def connectSubscriptionOf(gateway) {')).toEqual([
      'def connectSubscriptionOf(gateway) {',
      'try {',
      'return gateway.getConnector().getConnectStatus()',
      '} catch (Exception cause) {',
      'SubscriptionStatus errorStatus = new SubscriptionStatus()',
      'errorStatus.setErrorMessage(Blobs.createJSONBlobFromValue([message: cause.message, type: cause.getClass().getName()]).getString())',
      'errorStatus.setContractStatus(SubscriptionStatusType.UNKNOWN.getValue())',
      'return errorStatus;',
      '}',
      '}',
    ]);
  });

  it('gives the same script whatever parameters it is given', () => {
    expect(connectRegistration(LOGIN, TOKEN)).toBe(script);
  });
});

describe('the developed-studio-projects template', () => {
  it('keeps the installed Studio packages that are developed: the registered snapshot and the Connect projects of the login', () => {
    const script = developedStudioProjects(LOGIN, TOKEN);
    expect(statementsOf(script)).toEqual(expect.arrayContaining([
      'PackageManager packages = Framework.getService(PackageManager.class);',
      'RegistrationHelper registrations = new RegistrationHelper();',
      'Package registeredPackage = StudioSnapshotHelper.getSnapshot(packages.listRemoteAssociatedStudioPackages())',
      'packageNames.addAll(packages.listInstalledPackagesNames(PackageType.STUDIO));',
      'packageNames.retainAll(developedPackages);',
    ]));
    expect(blockOf(script, 'if (registeredPackage != null) {')).toEqual([
      'if (registeredPackage != null) {',
      'developedPackages.add(registeredPackage.name);',
      '}',
    ]);
  });

  it('reports each project with its registration flag, and the development mode', () => {
    const script = developedStudioProjects(LOGIN, TOKEN);
    expect(blockOf(script, 'List<Map> projectsOutput = packageNames.collect { packageName ->')).toEqual([
      'List<Map> projectsOutput = packageNames.collect { packageName ->',
      '[',
      'packageName: packageName,',
      'isRegistered: (registeredPackage != null && packageName == registeredPackage.name) || false',
      ']',
      '};',
    ]);
    expect(statementsOf(script)).toContain('boolean developmentMode = Framework.isDevModeSet();');
    expect(blockOf(script, 'Map output = [')).toEqual([
      'Map output = [',
      'projects: projectsOutput,',
      'developmentMode: developmentMode',
      '];',
    ]);
  });

  /** The statements of the script that look the developed projects up on Connect with the login and token. */
  const projectLookupOf = (login, token) => [
    `if ('${login}' != null && '${login}'.trim() != '') {`,
    `developedPackages.addAll(registrations.getAvailableProjectsForRegistration('${login}', '${token}').collect { it.symbolicName });`,
    '}',
  ];

  it('looks the Connect projects up with the login and token, only when a login is given', () => {
    const script = developedStudioProjects(LOGIN, TOKEN);
    expect(blockOf(script, projectLookupOf(LOGIN, TOKEN)[0])).toEqual(projectLookupOf(LOGIN, TOKEN));
    expect(statementsContaining(script, LOGIN)).toEqual(projectLookupOf(LOGIN, TOKEN).slice(0, 2));
    expect(statementsContaining(script, TOKEN)).toEqual([projectLookupOf(LOGIN, TOKEN)[1]]);
  });

  it('defaults the login and the token to empty strings', () => {
    const script = developedStudioProjects();
    expect(script).toBe(developedStudioProjects('', ''));
    expect(blockOf(script, projectLookupOf('', '')[0])).toEqual(projectLookupOf('', ''));
  });
});

describe('the installed-addons template', () => {
  it('lists the names of the packages installed on the server', () => {
    expect(statementsOf(installedAddons())).toEqual(expect.arrayContaining([
      'PackageManager pm = Framework.getService(PackageManager)',
      'String[] addons = pm.listInstalledPackagesNames()',
    ]));
  });

  it('gives the same script whatever parameters it is given', () => {
    expect(installedAddons(LOGIN, TOKEN)).toBe(installedAddons());
  });
});

describe('the register-developed-studio-project template', () => {
  /** The statements that register the instance with the given values. */
  const registrationOf = ({
    login, token, projectName, clid,
  }) => [
    `if ("${clid}".trim() != "") {`,
    `registrations.localRegisterInstance("${clid}", description)`,
    'registrations.getConnector()',
    '} else {',
    `registrations.remoteRegisterInstance("${login}", "${token}", "${projectName}", NuxeoClientInstanceType.DEV, "nuxeo web extension registration")`,
    '}',
  ];

  it('registers the instance locally with the CLID and re-connects when a CLID is given, remotely for the project otherwise', () => {
    const script = registerDevelopedStudioProject(LOGIN, TOKEN, PROJECT, CLID);
    const registration = registrationOf({
      login: LOGIN, token: TOKEN, projectName: PROJECT, clid: CLID,
    });

    expect(blockOf(script, registration[0])).toEqual(registration);
    expect(statementsOf(script)).toEqual(expect.arrayContaining([
      'ConnectRegistrationService registrations = Framework.getService(ConnectRegistrationService.class)',
      'String description = "nuxeo web extension registration"',
    ]));
  });

  it('puts the CLID in the local registration and the login, token and project in the remote one only', () => {
    const script = registerDevelopedStudioProject(LOGIN, TOKEN, PROJECT, CLID);
    const registration = registrationOf({
      login: LOGIN, token: TOKEN, projectName: PROJECT, clid: CLID,
    });

    expect(statementsContaining(script, CLID)).toEqual(registration.slice(0, 2));
    [LOGIN, TOKEN, PROJECT].forEach((value) => {
      expect(statementsContaining(script, `"${value}"`)).toEqual([registration[4]]);
    });
  });

  it('prints the CLID the server ends up with', () => {
    expect(declarationsOf(registerDevelopedStudioProject(LOGIN, TOKEN, PROJECT, CLID), 'clid'))
      .toEqual(['LogicalInstanceIdentifier clid = registrations.getCLID()']);
  });

  it('defaults the login, token, project name and CLID to empty strings', () => {
    const script = registerDevelopedStudioProject();
    const registration = registrationOf({
      login: '', token: '', projectName: '', clid: '',
    });

    expect(script).toBe(registerDevelopedStudioProject('', '', '', ''));
    expect(blockOf(script, registration[0])).toEqual(registration);
  });
});
