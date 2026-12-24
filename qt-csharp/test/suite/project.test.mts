// Copyright (C) 2026 The Qt Company Ltd.
// SPDX-License-Identifier: LicenseRef-Qt-Commercial OR LGPL-3.0-only

import { expect } from 'chai';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import * as vscode from 'vscode';
import {
  collectPreviewStagingGarbage,
  defaultQtRid,
  evaluateProject,
  inspectQtBridgeProject,
  parseProjectEvaluation,
  ProjectEvaluationCache,
  resolveQtBridgeQtDir,
  QtBridgeProjectSnapshot,
  type EvaluatedProject,
  type ProjectEvaluator
} from '@/project.mjs';
import { QtBridgeProjectManager } from '@/project-manager.mjs';
import { findDotNetPathEntry, type QtBridgeQmlMetadata } from 'qt-lib';

function normalizedPath(filePath: string | undefined) {
  return process.platform === 'win32' ? filePath?.toLowerCase() : filePath;
}

describe('Qt Bridge project discovery', () => {
  let testDirectory: string;

  beforeEach(async () => {
    testDirectory = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'qt-csharp-project-')
    );
  });

  afterEach(async () => {
    await fs.promises.rm(testDirectory, { recursive: true, force: true });
  });

  // Without an explicit evaluator, no MSBuild process is started.
  const noEvaluation: ProjectEvaluator = () => Promise.resolve(undefined);

  async function inspect(
    projectXml: string,
    evaluate: ProjectEvaluator = noEvaluation
  ) {
    const projectFile = path.join(testDirectory, 'Application.csproj');
    await fs.promises.writeFile(projectFile, projectXml, 'utf8');
    return inspectQtBridgeProject(vscode.Uri.file(projectFile), {}, evaluate);
  }

  it('maps macOS architectures to Qt Bridge package RIDs', () => {
    expect(defaultQtRid('darwin', 'arm64')).to.equal('osx-arm64');
    expect(defaultQtRid('darwin', 'x64')).to.equal('osx-x64');
  });

  it('preserves PATH when dotnet is already available', async () => {
    const pathDirectory = path.join(testDirectory, 'path');
    await fs.promises.mkdir(pathDirectory);
    await fs.promises.writeFile(
      path.join(pathDirectory, 'dotnet.exe'),
      '',
      'utf8'
    );

    expect(
      findDotNetPathEntry(
        {
          PATH: pathDirectory,
          DOTNET_ROOT_X64: path.join(testDirectory, 'fallback')
        },
        'win32',
        'x64'
      )
    ).to.be.undefined;
  });

  it('uses DOTNET_HOST_PATH when PATH does not contain dotnet', async () => {
    const dotNetDirectory = path.join(testDirectory, 'host');
    const dotNetHostPath = path.join(dotNetDirectory, 'dotnet');
    await fs.promises.mkdir(dotNetDirectory);
    await fs.promises.writeFile(dotNetHostPath, '', 'utf8');

    expect(
      findDotNetPathEntry(
        {
          PATH: '',
          DOTNET_HOST_PATH: dotNetHostPath
        },
        'darwin',
        'arm64'
      )
    ).to.equal(path.resolve(dotNetDirectory));
  });

  it('finds a dotnet-install installation in LOCALAPPDATA', async () => {
    const dotNetDirectory = path.join(testDirectory, 'Microsoft', 'dotnet');
    await fs.promises.mkdir(dotNetDirectory, { recursive: true });
    await fs.promises.writeFile(
      path.join(dotNetDirectory, 'dotnet.exe'),
      '',
      'utf8'
    );

    // Neither PATH nor DOTNET_ROOT point to the dotnet-install location, and
    // ProgramFiles points to an empty directory, so that a .NET installation
    // of the test machine is not found first.
    expect(
      findDotNetPathEntry(
        {
          PATH: '',
          ProgramFiles: path.join(testDirectory, 'Program Files'),
          LOCALAPPDATA: testDirectory
        },
        'win32',
        'x64'
      )
    ).to.equal(path.resolve(dotNetDirectory));
  });

  it('finds a dotnet-install installation in the home directory', async function () {
    // The system locations cannot be redirected, and a .NET installation in
    // one of them is found before the home directory.
    const systemLocations = [
      '/usr/local/share/dotnet',
      '/opt/homebrew/share/dotnet'
    ];
    if (systemLocations.some((location) => fs.existsSync(location))) {
      this.skip();
    }
    const dotNetDirectory = path.join(testDirectory, '.dotnet');
    await fs.promises.mkdir(dotNetDirectory);
    await fs.promises.writeFile(
      path.join(dotNetDirectory, 'dotnet'),
      '',
      'utf8'
    );

    // Neither PATH nor DOTNET_ROOT point to the dotnet-install location.
    expect(
      findDotNetPathEntry({ PATH: '', HOME: testDirectory }, 'darwin', 'arm64')
    ).to.equal(path.resolve(dotNetDirectory));
  });

  for (const scenario of [
    {
      name: 'Windows x64',
      platform: 'win32' as NodeJS.Platform,
      architecture: 'x64',
      variable: 'DOTNET_ROOT_X64',
      executable: 'dotnet.exe'
    },
    {
      name: 'Linux x64',
      platform: 'linux' as NodeJS.Platform,
      architecture: 'x64',
      variable: 'DOTNET_ROOT_X64',
      executable: 'dotnet'
    },
    {
      name: 'macOS ARM64',
      platform: 'darwin' as NodeJS.Platform,
      architecture: 'arm64',
      variable: 'DOTNET_ROOT_ARM64',
      executable: 'dotnet'
    }
  ] as const) {
    it(`resolves ${scenario.name} architecture-specific DOTNET_ROOT`, async () => {
      const dotNetRoot = path.join(
        testDirectory,
        scenario.platform,
        scenario.architecture
      );
      await fs.promises.mkdir(dotNetRoot, { recursive: true });
      await fs.promises.writeFile(
        path.join(dotNetRoot, scenario.executable),
        '',
        'utf8'
      );

      expect(
        findDotNetPathEntry(
          {
            PATH: '',
            [scenario.variable]: dotNetRoot,
            DOTNET_ROOT: path.join(testDirectory, 'generic')
          },
          scenario.platform,
          scenario.architecture
        )
      ).to.equal(path.resolve(dotNetRoot));
    });
  }

  it('detects a literal package reference and explicit QtDir', async () => {
    const qtDir = path.join(testDirectory, 'Qt');
    const project = await inspect(`
      <Project Sdk="Microsoft.NET.Sdk">
        <PropertyGroup><QtDir>${qtDir}</QtDir></PropertyGroup>
        <ItemGroup>
          <PackageReference Include="QtGroup.Qt.Bridge.CSharp.win-x64"
            Version="1.2.3" />
        </ItemGroup>
      </Project>`);

    expect(project?.packageId).to.equal('QtGroup.Qt.Bridge.CSharp.win-x64');
    expect(project?.packageVersion).to.equal('1.2.3');
    expect(project?.qtDir).to.equal(qtDir);
  });

  it('accepts single-quoted package attributes in any order', async () => {
    const project = await inspect(`
      <Project Sdk="Microsoft.NET.Sdk">
        <ItemGroup>
          <PackageReference Version='1.2.3'
            Include='QtGroup.Qt.Bridge.CSharp.win-x64' />
        </ItemGroup>
      </Project>`);

    expect(project?.packageId).to.equal('QtGroup.Qt.Bridge.CSharp.win-x64');
    expect(project?.packageVersion).to.equal('1.2.3');
  });

  it('accepts case-insensitive package IDs and nested versions', async () => {
    const project = await inspect(`
      <Project Sdk="Microsoft.NET.Sdk">
        <ItemGroup>
          <PackageReference Include="qtgroup.qt.bridge.csharp.linux-x64">
            <Version>2.3.4</Version>
          </PackageReference>
        </ItemGroup>
      </Project>`);

    expect(project?.packageId).to.equal('qtgroup.qt.bridge.csharp.linux-x64');
    expect(project?.packageVersion).to.equal('2.3.4');
  });

  it('ignores commented Qt Bridge package references', async () => {
    const project = await inspect(`
      <Project Sdk="Microsoft.NET.Sdk">
        <ItemGroup>
          <!-- <PackageReference
            Include="QtGroup.Qt.Bridge.CSharp.win-x64" Version="1.2.3" /> -->
        </ItemGroup>
      </Project>`);

    expect(project).to.be.undefined;
  });

  it('does not treat QtDir alone as proof of a Qt Bridge project', async () => {
    const project = await inspect(`
      <Project Sdk="Microsoft.NET.Sdk">
        <PropertyGroup>
          <QtDir>/opt/Qt</QtDir>
        </PropertyGroup>
      </Project>`);

    expect(project).to.be.undefined;
  });

  it('does not treat QtInstallRoot alone as proof of a Qt Bridge project', async () => {
    const project = await inspect(`
      <Project Sdk="Microsoft.NET.Sdk">
        <PropertyGroup>
          <QtInstallRoot>/opt/Qt</QtInstallRoot>
        </PropertyGroup>
      </Project>`);

    expect(project).to.be.undefined;
  });

  it('does not use QtInstallRoot as the Qt directory', async () => {
    const qtInstallRoot = path.join(testDirectory, 'QtInstallRoot');
    const previousQtInstallRoot = process.env.QtInstallRoot;
    process.env.QtInstallRoot = qtInstallRoot;
    try {
      const project = await inspect(`
        <Project Sdk="Microsoft.NET.Sdk">
          <PropertyGroup><QtInstallRoot>${qtInstallRoot}</QtInstallRoot></PropertyGroup>
          <ItemGroup>
            <PackageReference Include="QtGroup.Qt.Bridge.CSharp.win-arm64"
              Version="1.2.3" />
          </ItemGroup>
        </Project>`);

      expect(project).to.not.be.undefined;
      expect(project?.qtDir).to.not.equal(qtInstallRoot);
      expect(resolveQtBridgeQtDir(undefined)).to.not.equal(qtInstallRoot);
    } finally {
      if (previousQtInstallRoot === undefined) {
        delete process.env.QtInstallRoot;
      } else {
        process.env.QtInstallRoot = previousQtInstallRoot;
      }
    }
  });

  it('resolves QtDir fallbacks by precedence', () => {
    const fallbacks = {
      configuredQtDir: '/settings/Qt',
      selectedQtDir: '/qt-core/Qt'
    };

    expect(
      resolveQtBridgeQtDir('/project/Qt', fallbacks, '/environment/Qt')
    ).to.equal('/project/Qt');
    expect(
      resolveQtBridgeQtDir(undefined, fallbacks, '/environment/Qt')
    ).to.equal('/settings/Qt');
    expect(
      resolveQtBridgeQtDir(
        undefined,
        { selectedQtDir: fallbacks.selectedQtDir },
        '/environment/Qt'
      )
    ).to.equal('/environment/Qt');
    expect(
      resolveQtBridgeQtDir(
        undefined,
        { selectedQtDir: fallbacks.selectedQtDir },
        ''
      )
    ).to.equal('/qt-core/Qt');
  });

  it('resolves a templated package reference', async () => {
    const project = await inspect(`
      <Project Sdk="Microsoft.NET.Sdk">
        <PropertyGroup>
          <QtBridgePackageId>QtGroup.Qt.Bridge.CSharp.linux-x64</QtBridgePackageId>
          <QtBridgeTemplateRid>linux-x64</QtBridgeTemplateRid>
          <BridgeVersion>2.0.0</BridgeVersion>
        </PropertyGroup>
        <ItemGroup>
          <PackageReference Include="$(QtBridgePackageId)"
            Version="$(BridgeVersion)" />
        </ItemGroup>
      </Project>`);

    expect(project?.packageId).to.equal('QtGroup.Qt.Bridge.CSharp.linux-x64');
    expect(project?.packageVersion).to.equal('2.0.0');
  });

  it('does not infer a package RID from conditional properties', async () => {
    const project = await inspect(`
      <Project Sdk="Microsoft.NET.Sdk">
        <PropertyGroup>
          <QtBridgeTemplateArch Condition="'$(Platform)' == 'x64'">x64</QtBridgeTemplateArch>
          <QtBridgeTemplateArch Condition="'$(Platform)' == 'arm64'">arm64</QtBridgeTemplateArch>
          <QtBridgeTemplateRid Condition="$([MSBuild]::IsOSPlatform('Windows'))">win-x64</QtBridgeTemplateRid>
          <QtBridgeTemplateRid Condition="$([MSBuild]::IsOSPlatform('Linux'))">linux-$(QtBridgeTemplateArch)</QtBridgeTemplateRid>
          <QtBridgePackageId>QtGroup.Qt.Bridge.CSharp.$(QtBridgeTemplateRid)</QtBridgePackageId>
        </PropertyGroup>
        <ItemGroup>
          <PackageReference Include="$(QtBridgePackageId)" />
        </ItemGroup>
      </Project>`);

    expect(project?.packageId).to.equal(
      `QtGroup.Qt.Bridge.CSharp.${defaultQtRid()}`
    );
  });

  it('resolves the package RID of the current project template', async () => {
    const project = await inspect(`
      <Project Sdk="Microsoft.NET.Sdk">
        <PropertyGroup>
          <QtBridgeRuntimeId>linux-arm64</QtBridgeRuntimeId>
        </PropertyGroup>
        <ItemGroup>
          <PackageReference Include="$(QtBridgePackageId)" Version="0.5.*" />
        </ItemGroup>
      </Project>`);

    expect(project?.packageId).to.equal('QtGroup.Qt.Bridge.CSharp.linux-arm64');
    expect(project?.packageVersion).to.equal('0.5.*');
  });

  function recordingEvaluator(result: EvaluatedProject | undefined) {
    const evaluated: string[] = [];
    const evaluate: ProjectEvaluator = (projectFile) => {
      evaluated.push(projectFile);
      return Promise.resolve(result);
    };
    return { evaluate, evaluated };
  }

  const plainProject = `
    <Project Sdk="Microsoft.NET.Sdk">
      <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>
    </Project>`;

  it('detects a package reference from Directory.Build.props by evaluation', async () => {
    await fs.promises.writeFile(
      path.join(testDirectory, 'Directory.Build.props'),
      '<Project />',
      'utf8'
    );
    const { evaluate, evaluated } = recordingEvaluator({
      packageReferences: [
        { id: 'Some.Other.Package', version: '1.0.0' },
        { id: 'QtGroup.Qt.Bridge.CSharp.linux-x64', version: '0.5.2' }
      ],
      nugetPackageRoot: '/home/user/.nuget/packages/'
    });
    const project = await inspect(plainProject, evaluate);

    expect(evaluated).to.have.length(1);
    expect(project?.packageId).to.equal('QtGroup.Qt.Bridge.CSharp.linux-x64');
    expect(project?.packageVersion).to.equal('0.5.2');
    expect(project?.nugetPackageRoot).to.equal('/home/user/.nuget/packages/');
  });

  it('prefers the evaluated package over the inferred template RID', async () => {
    const { evaluate } = recordingEvaluator({
      packageReferences: [
        { id: 'QtGroup.Qt.Bridge.CSharp.win-arm64', version: '0.5.*' }
      ],
      nugetPackageRoot: undefined
    });
    const project = await inspect(
      `
      <Project Sdk="Microsoft.NET.Sdk">
        <PropertyGroup><QtBridgeRuntimeId>linux-x64</QtBridgeRuntimeId></PropertyGroup>
        <ItemGroup>
          <PackageReference Include="$(QtBridgePackageId)" Version="0.5.*" />
        </ItemGroup>
      </Project>`,
      evaluate
    );

    expect(project?.packageId).to.equal('QtGroup.Qt.Bridge.CSharp.win-arm64');
    expect(project?.packageVersion).to.equal('0.5.*');
  });

  it('falls back to the inferred template RID without an evaluation', async () => {
    const project = await inspect(`
      <Project Sdk="Microsoft.NET.Sdk">
        <PropertyGroup><QtBridgeRuntimeId>linux-x64</QtBridgeRuntimeId></PropertyGroup>
        <ItemGroup>
          <PackageReference Include="$(QtBridgePackageId)" Version="0.5.*" />
        </ItemGroup>
      </Project>`);

    expect(project?.packageId).to.equal('QtGroup.Qt.Bridge.CSharp.linux-x64');
  });

  it('does not evaluate a project with a literal package reference', async () => {
    const { evaluate, evaluated } = recordingEvaluator(undefined);
    const project = await inspect(
      `
      <Project Sdk="Microsoft.NET.Sdk">
        <ItemGroup>
          <PackageReference Include="QtGroup.Qt.Bridge.CSharp.win-x64" Version="0.5.0" />
        </ItemGroup>
      </Project>`,
      evaluate
    );

    expect(project?.packageId).to.equal('QtGroup.Qt.Bridge.CSharp.win-x64');
    expect(evaluated).to.be.empty;
  });

  it('takes the packages folder of the restore without an evaluation', async () => {
    const packagesFolder = path.join(testDirectory, 'packages');
    await fs.promises.mkdir(packagesFolder);
    await fs.promises.mkdir(path.join(testDirectory, 'obj'));
    await fs.promises.writeFile(
      path.join(testDirectory, 'obj', 'project.assets.json'),
      JSON.stringify({ packageFolders: { [packagesFolder]: {} } }),
      'utf8'
    );

    const project = await inspect(
      '<Project><ItemGroup><PackageReference ' +
        'Include="QtGroup.Qt.Bridge.CSharp.win-x64" Version="0.5.0" />' +
        '</ItemGroup></Project>',
      () => Promise.reject(new Error('unexpected evaluation'))
    );

    expect(project?.nugetPackageRoot).to.equal(packagesFolder);
  });

  it('does not evaluate a project that MSBuild cannot extend', async () => {
    const { evaluate, evaluated } = recordingEvaluator({
      packageReferences: [
        { id: 'QtGroup.Qt.Bridge.CSharp.linux-x64', version: '0.5.0' }
      ],
      nugetPackageRoot: undefined
    });
    const project = await inspect(plainProject, evaluate);

    expect(project).to.be.undefined;
    expect(evaluated).to.be.empty;
  });

  it('ignores the templates package in the evaluation', async () => {
    await fs.promises.writeFile(
      path.join(testDirectory, 'Directory.Packages.props'),
      '<Project />',
      'utf8'
    );
    const { evaluate } = recordingEvaluator({
      packageReferences: [
        { id: 'QtGroup.Qt.Bridge.CSharp.Templates', version: '0.5.0' }
      ],
      nugetPackageRoot: undefined
    });
    const project = await inspect(plainProject, evaluate);

    expect(project).to.be.undefined;
  });

  it('parses package versions from central package management', () => {
    const evaluation = parseProjectEvaluation(
      JSON.stringify({
        Properties: { NuGetPackageRoot: '' },
        Items: {
          PackageReference: [
            { Identity: 'QtGroup.Qt.Bridge.CSharp.linux-x64', Version: '' },
            { Identity: 'Overridden', Version: '', VersionOverride: '2.0.0' },
            { Identity: 'Inline', Version: '3.0.0' }
          ],
          PackageVersion: [
            {
              Identity: 'qtgroup.qt.bridge.csharp.linux-x64',
              Version: '0.5.1'
            },
            { Identity: 'Overridden', Version: '1.0.0' }
          ]
        }
      })
    );

    expect(evaluation.nugetPackageRoot).to.be.undefined;
    expect(evaluation.packageReferences).to.deep.equal([
      { id: 'QtGroup.Qt.Bridge.CSharp.linux-x64', version: '0.5.1' },
      { id: 'Overridden', version: '2.0.0' },
      { id: 'Inline', version: '3.0.0' }
    ]);
  });

  it('evaluates a package ID from a property with MSBuild', async function () {
    this.timeout(60000);
    // Evaluation only, the package does not need to exist.
    const projectFile = path.join(testDirectory, 'Application.csproj');
    await fs.promises.writeFile(
      projectFile,
      `
      <Project Sdk="Microsoft.NET.Sdk">
        <PropertyGroup>
          <TargetFramework>net8.0</TargetFramework>
          <MyProperty>QtGroup.Qt.Bridge.CSharp.linux-x64</MyProperty>
        </PropertyGroup>
        <ItemGroup>
          <PackageReference Include="$(MyProperty)" Version="0.5.*" />
        </ItemGroup>
      </Project>`,
      'utf8'
    );

    const dotNetName = process.platform === 'win32' ? 'dotnet.exe' : 'dotnet';
    const dotNetDirectory = findDotNetPathEntry();
    try {
      await promisify(execFile)(
        dotNetDirectory ? path.join(dotNetDirectory, dotNetName) : dotNetName,
        ['--version'],
        { env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } }
      );
    } catch {
      // No .NET SDK on this machine.
      this.skip();
    }

    const evaluation = await evaluateProject(projectFile);
    expect(evaluation).to.not.be.undefined;
    expect(evaluation?.packageReferences).to.deep.include({
      id: 'QtGroup.Qt.Bridge.CSharp.linux-x64',
      version: '0.5.*'
    });
    expect(fs.existsSync(path.join(testDirectory, 'obj'))).to.be.false;
  });

  it('detects imported Qt Bridge targets', async () => {
    const project = await inspect(`
      <Project Sdk="Microsoft.NET.Sdk">
        <Import Project="build/Qt.Bridge.targets" />
      </Project>`);

    expect(project).not.to.be.undefined;
    expect(project?.packageId).to.be.undefined;
  });

  it('ignores unrelated C# projects', async () => {
    const project = await inspect(`
      <Project Sdk="Microsoft.NET.Sdk">
        <PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>
      </Project>`);

    expect(project).to.be.undefined;
  });

  it('keeps multiple projects and resolves the closest containing project', async () => {
    const firstDirectory = path.join(testDirectory, 'First');
    const secondDirectory = path.join(testDirectory, 'Second');
    await fs.promises.mkdir(firstDirectory);
    await fs.promises.mkdir(secondDirectory);
    await Promise.all(
      [firstDirectory, secondDirectory].map((directory) =>
        fs.promises.writeFile(
          path.join(directory, `${path.basename(directory)}.csproj`),
          '<Project><Import Project="Qt.Bridge.targets" /></Project>',
          'utf8'
        )
      )
    );
    const folder: vscode.WorkspaceFolder = {
      uri: vscode.Uri.file(testDirectory),
      name: 'workspace',
      index: 0
    };
    const manager = new QtBridgeProjectManager();

    try {
      await manager.refreshFolder(folder, false);

      expect(manager.getProjects()).to.have.length(2);
      expect(manager.getProject(folder)).to.be.undefined;
      const resolvedProject = manager.getProjectForUri(
        vscode.Uri.file(path.join(firstDirectory, 'Main.qml'))
      );
      const expectedProject = path.join(firstDirectory, 'First.csproj');
      expect(
        process.platform === 'win32'
          ? resolvedProject?.projectFile.fsPath.toLowerCase()
          : resolvedProject?.projectFile.fsPath
      ).to.equal(
        process.platform === 'win32'
          ? expectedProject.toLowerCase()
          : expectedProject
      );
    } finally {
      manager.dispose();
    }
  });

  it('keeps a project that cannot be read at the moment', async () => {
    const folder: vscode.WorkspaceFolder = {
      uri: vscode.Uri.file(testDirectory),
      name: 'workspace',
      index: 0
    };
    const projectFile = path.join(testDirectory, 'Application.csproj');
    const write = (content: string) =>
      fs.promises.writeFile(projectFile, content, 'utf8');
    const manager = new QtBridgeProjectManager();

    try {
      await write(
        '<Project><ItemGroup><PackageReference ' +
          'Include="QtGroup.Qt.Bridge.CSharp.win-x64" Version="0.5.0" />' +
          '</ItemGroup></Project>'
      );
      await manager.refreshFolder(folder, false);
      expect(manager.getProjects()).to.have.length(1);

      await write('<Project><ItemGroup><PackageReference Include="Qt');
      await manager.refreshFolder(folder, false);
      expect(manager.getProjects()).to.have.length(1);

      await write('');
      await manager.refreshFolder(folder, false);
      expect(manager.getProjects()).to.have.length(1);

      await write('\uFEFF<Project />');
      await manager.refreshFolder(folder, false);
      expect(manager.getProjects()).to.be.empty;
    } finally {
      manager.dispose();
    }
  });

  it('cannot tell without the evaluation that the project needs', async () => {
    const failure = await inspect(
      '<Project><Import Project="common.props" /></Project>'
    ).then(
      () => undefined,
      (error: unknown) => error
    );

    expect(failure).to.be.instanceOf(Error);
  });

  it('evaluates again only after a change that affects the project', async () => {
    const evaluated: string[] = [];
    let result: EvaluatedProject | undefined = {
      packageReferences: [],
      nugetPackageRoot: undefined
    };
    const cache = new ProjectEvaluationCache((projectFile) => {
      evaluated.push(path.basename(projectFile));
      return Promise.resolve(result);
    });
    const first = path.join(testDirectory, 'first', 'First.csproj');
    const second = path.join(testDirectory, 'second', 'Second.csproj');
    const evaluateBoth = async () => {
      evaluated.length = 0;
      await cache.evaluate(first);
      await cache.evaluate(second);
      return evaluated;
    };

    expect(await evaluateBoth()).to.have.length(2);
    expect(await evaluateBoth()).to.be.empty;

    cache.forget(first);
    expect(await evaluateBoth()).to.deep.equal(['First.csproj']);

    cache.forget(
      path.join(testDirectory, 'second', 'obj', 'project.assets.json')
    );
    expect(await evaluateBoth()).to.deep.equal(['Second.csproj']);

    cache.forget(path.join(testDirectory, 'first', 'Directory.Build.props'));
    expect(await evaluateBoth()).to.deep.equal(['First.csproj']);

    cache.forget(path.join(testDirectory, 'Directory.Packages.props'));
    expect(await evaluateBoth()).to.have.length(2);

    result = undefined;
    cache.forget(first);
    await cache.evaluate(first);
    expect(await evaluateBoth()).to.deep.equal(['First.csproj']);
  });

  it('keeps evaluation and ready metadata across a refresh', async () => {
    const folder: vscode.WorkspaceFolder = {
      uri: vscode.Uri.file(testDirectory),
      name: 'workspace',
      index: 0
    };
    const projectFile = path.join(testDirectory, 'Application.csproj');
    const outputDirectory = path.join(testDirectory, 'obj', 'Debug');
    const readyFile = path.join(outputDirectory, 'ready');
    await fs.promises.mkdir(outputDirectory, { recursive: true });
    await Promise.all([
      fs.promises.writeFile(projectFile, '<Project />', 'utf8'),
      fs.promises.writeFile(
        path.join(testDirectory, 'Directory.Build.props'),
        '<Project />',
        'utf8'
      ),
      fs.promises.writeFile(readyFile, '', 'utf8'),
      fs.promises.writeFile(
        path.join(outputDirectory, 'qtbridge-qml.ide.json'),
        JSON.stringify({
          version: 1,
          projectFile,
          configuration: 'Debug',
          qml: {
            sourceDir: testDirectory,
            projectSourceDir: testDirectory,
            buildDirs: [outputDirectory],
            importPaths: []
          },
          qmlLanguageServer: { disableCMakeCalls: true, readyFile }
        }),
        'utf8'
      )
    ]);
    let evaluations = 0;
    const manager = new QtBridgeProjectManager(() => {
      ++evaluations;
      return Promise.resolve({
        packageReferences: [
          { id: 'QtGroup.Qt.Bridge.CSharp.win-x64', version: '0.5.0' }
        ],
        nugetPackageRoot: undefined
      });
    });

    try {
      await manager.refreshFolder(folder, false);
      expect(manager.getProjects()[0]?.isMetadataReady).to.be.true;

      // A build removes the marker until its output is complete.
      await fs.promises.rm(readyFile);
      await manager.refreshFolder(folder, false);

      expect(manager.getProjects()[0]?.isMetadataReady).to.be.true;
      expect(evaluations).to.equal(1);
    } finally {
      manager.dispose();
    }
  });

  it('serializes concurrent refreshes for the same folder', async () => {
    const folder: vscode.WorkspaceFolder = {
      uri: vscode.Uri.file(testDirectory),
      name: 'workspace',
      index: 0
    };
    const manager = new QtBridgeProjectManager();
    const testManager = manager as unknown as {
      refreshFolderImpl(
        folder: vscode.WorkspaceFolder,
        notify: boolean
      ): Promise<void>;
    };
    const started: number[] = [];
    let releaseFirstRefresh: (() => void) | undefined;
    const firstRefreshStarted = new Promise<void>((resolve) => {
      releaseFirstRefresh = resolve;
    });
    const firstRefreshComplete = new Promise<void>((resolve) => {
      testManager.refreshFolderImpl = async () => {
        started.push(started.length + 1);
        if (started.length === 1) {
          resolve();
          await firstRefreshStarted;
        }
      };
    });

    try {
      const firstRefresh = manager.refreshFolder(folder, false);
      await firstRefreshComplete;
      const secondRefresh = manager.refreshFolder(folder, false);

      await Promise.resolve();
      expect(started).to.deep.equal([1]);
      releaseFirstRefresh?.();
      await Promise.all([firstRefresh, secondRefresh]);

      expect(started).to.deep.equal([1, 2]);
    } finally {
      manager.dispose();
    }
  });

  it('prepares and disposes a staged QML Preview launch', async () => {
    const projectFile = path.join(testDirectory, 'Application.csproj');
    const managedOutputDir = path.join(testDirectory, 'bin', 'Debug');
    const nativeOutputDir = path.join(testDirectory, 'obj', 'native');
    const nativeHostPath = path.join(nativeOutputDir, 'Application.exe');
    const qtDir = path.join(testDirectory, 'Qt');
    await Promise.all([
      fs.promises.mkdir(managedOutputDir, { recursive: true }),
      fs.promises.mkdir(nativeOutputDir, { recursive: true }),
      fs.promises.mkdir(path.join(qtDir, 'qml'), { recursive: true })
    ]);
    await Promise.all([
      fs.promises.writeFile(projectFile, '<Project />', 'utf8'),
      fs.promises.writeFile(
        path.join(managedOutputDir, 'Application.dll'),
        'managed',
        'utf8'
      ),
      fs.promises.writeFile(nativeHostPath, 'template', 'utf8'),
      fs.promises.writeFile(
        path.join(managedOutputDir, 'Application.exe'),
        'patched application',
        'utf8'
      )
    ]);

    const folder: vscode.WorkspaceFolder = {
      uri: vscode.Uri.file(testDirectory),
      name: 'workspace',
      index: 0
    };
    const project = new QtBridgeProjectSnapshot(folder, {
      projectFile,
      packageId: 'QtGroup.Qt.Bridge.CSharp.win-x64',
      packageVersion: '1.0.0',
      qtDir
    });
    const metadata: QtBridgeQmlMetadata = {
      metadataFile: path.join(testDirectory, 'obj', 'qtbridge-qml.ide.json'),
      version: 1,
      projectFile,
      configuration: 'Debug',
      targetFramework: 'net10.0',
      application: {
        assemblyName: 'Application',
        executableName: 'Application.exe',
        managedOutputDir,
        managedHostPath: path.join(managedOutputDir, 'Application.exe'),
        nativeHostPath
      },
      qml: {
        sourceDir: path.join(testDirectory, 'obj', 'native', 'source'),
        projectSourceDir: testDirectory,
        buildDirs: [path.join(testDirectory, 'obj', 'native', 'build')],
        importPaths: [path.join(testDirectory, 'imports')],
        files: []
      },
      qmlLanguageServer: undefined
    };
    project.updateMetadata(metadata, true);

    const firstLaunch = await project.prepareQmlPreview();
    const secondLaunch = await project.prepareQmlPreview();
    expect(firstLaunch).not.to.be.undefined;
    expect(secondLaunch).not.to.be.undefined;
    if (!firstLaunch || !secondLaunch) {
      throw new Error('Expected a QML Preview launch');
    }

    expect(firstLaunch.executable).not.to.equal(secondLaunch.executable);
    expect(await fs.promises.readFile(firstLaunch.executable, 'utf8')).to.equal(
      'patched application'
    );
    expect(normalizedPath(firstLaunch.cwd)).to.equal(
      normalizedPath(testDirectory)
    );
    expect(normalizedPath(firstLaunch.pathEntries[0])).to.equal(
      normalizedPath(path.join(qtDir, 'bin'))
    );
    expect(firstLaunch.environment.QML_IMPORT_PATH).to.include(
      path.join(path.dirname(firstLaunch.executable), 'qml')
    );
    expect(firstLaunch.environment.QML_IMPORT_PATH).to.include(
      path.join(testDirectory, 'imports')
    );

    const firstStagingDirectory = path.dirname(firstLaunch.executable);
    const secondStagingDirectory = path.dirname(secondLaunch.executable);
    const firstOwner = JSON.parse(
      await fs.promises.readFile(
        path.join(firstStagingDirectory, '.qt-qml-preview-owner.json'),
        'utf8'
      )
    ) as { pid: number };
    expect(firstOwner.pid).to.equal(process.pid);
    firstLaunch.dispose();
    for (
      let attempt = 0;
      attempt < 20 && fs.existsSync(firstStagingDirectory);
      ++attempt
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(fs.existsSync(firstStagingDirectory)).to.equal(false);
    expect(fs.existsSync(secondStagingDirectory)).to.equal(true);
    secondLaunch.dispose();
    for (
      let attempt = 0;
      attempt < 20 && fs.existsSync(secondStagingDirectory);
      ++attempt
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(fs.existsSync(secondStagingDirectory)).to.equal(false);
  });

  it('rejects a missing application host without launching the native template', async () => {
    const managedOutputDir = path.join(testDirectory, 'bin');
    const nativeHostPath = path.join(testDirectory, 'native-template');
    await fs.promises.mkdir(managedOutputDir);
    await fs.promises.writeFile(nativeHostPath, 'native template');
    const projectFile = path.join(testDirectory, 'Application.csproj');
    const project = new QtBridgeProjectSnapshot(
      { uri: vscode.Uri.file(testDirectory), name: 'workspace', index: 0 },
      {
        projectFile,
        packageId: undefined,
        packageVersion: undefined,
        qtDir: undefined
      }
    );
    project.updateMetadata(
      {
        application: {
          assemblyName: 'Application',
          executableName: 'Application',
          managedOutputDir,
          nativeHostPath
        }
      } as QtBridgeQmlMetadata,
      true
    );

    let failure: unknown;
    try {
      await project.prepareQmlPreview();
    } catch (error) {
      failure = error;
    }
    expect(failure).to.be.instanceOf(Error);
    expect((failure as Error).message).to.include('Build the application');
    expect(await fs.promises.readFile(nativeHostPath, 'utf8')).to.equal(
      'native template'
    );
  });
});

describe('Qt Bridge preview staging cleanup', () => {
  let stagingRoot: string;

  beforeEach(async () => {
    stagingRoot = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'qt-csharp-staging-')
    );
  });

  afterEach(async () => {
    await fs.promises.rm(stagingRoot, { recursive: true, force: true });
  });

  async function createLaunchDirectory(
    assembly: string,
    key: string,
    name: string,
    ageMs = 0,
    ownerPid?: number
  ) {
    const launchDirectory = path.join(stagingRoot, assembly, key, name);
    await fs.promises.mkdir(launchDirectory, { recursive: true });
    await fs.promises.writeFile(
      path.join(launchDirectory, 'Application.dll'),
      'managed',
      'utf8'
    );
    if (ownerPid !== undefined) {
      await fs.promises.writeFile(
        path.join(launchDirectory, '.qt-qml-preview-owner.json'),
        JSON.stringify({ pid: ownerPid, createdAt: Date.now() - ageMs }),
        'utf8'
      );
    }
    if (ageMs > 0) {
      const modified = new Date(Date.now() - ageMs);
      await fs.promises.utimes(launchDirectory, modified, modified);
    }
    return launchDirectory;
  }

  it('removes stale directories owned by exited hosts and keeps live ones', async () => {
    const stale = await createLaunchDirectory(
      'Application',
      'key',
      'launch-stale',
      60 * 60 * 1000,
      1
    );
    const live = await createLaunchDirectory(
      'Application',
      'key',
      'launch-live',
      60 * 60 * 1000,
      2
    );

    const result = await collectPreviewStagingGarbage({
      stagingRoot,
      maxAgeMs: 30 * 60 * 1000,
      isProcessAlive: (pid) => pid === 2
    });

    expect(result.removed).to.deep.equal([stale]);
    expect(result.skipped).to.deep.equal([]);
    expect(fs.existsSync(stale)).to.equal(false);
    expect(fs.existsSync(live)).to.equal(true);
  });

  it('keeps unmarked legacy directories', async () => {
    const legacy = await createLaunchDirectory(
      'Application',
      'key',
      'launch-legacy',
      60 * 60 * 1000
    );

    const result = await collectPreviewStagingGarbage({
      stagingRoot,
      maxAgeMs: 30 * 60 * 1000
    });

    expect(result.removed).to.deep.equal([]);
    expect(fs.existsSync(legacy)).to.equal(true);
  });

  it('keeps directories with malformed owner markers', async () => {
    const launchDirectory = await createLaunchDirectory(
      'Application',
      'key',
      'launch-invalid',
      60 * 60 * 1000
    );
    await fs.promises.writeFile(
      path.join(launchDirectory, '.qt-qml-preview-owner.json'),
      'not json',
      'utf8'
    );

    const result = await collectPreviewStagingGarbage({
      stagingRoot,
      maxAgeMs: 30 * 60 * 1000,
      isProcessAlive: () => false
    });

    expect(result.removed).to.deep.equal([]);
    expect(fs.existsSync(launchDirectory)).to.equal(true);
  });

  it('prunes directories left empty by the sweep', async () => {
    await createLaunchDirectory(
      'Application',
      'key',
      'launch-stale',
      60 * 60 * 1000,
      1
    );

    await collectPreviewStagingGarbage({
      stagingRoot,
      maxAgeMs: 30 * 60 * 1000,
      isProcessAlive: () => false
    });

    expect(fs.existsSync(path.join(stagingRoot, 'Application'))).to.equal(
      false
    );
    expect(fs.existsSync(stagingRoot)).to.equal(true);
  });

  it('keeps parent directories that still hold a live launch', async () => {
    await createLaunchDirectory(
      'Application',
      'key',
      'launch-stale',
      60 * 60 * 1000,
      1
    );
    const recent = await createLaunchDirectory(
      'Application',
      'key',
      'launch-recent',
      0,
      2
    );

    await collectPreviewStagingGarbage({
      stagingRoot,
      maxAgeMs: 30 * 60 * 1000,
      isProcessAlive: (pid) => pid === 2
    });

    expect(fs.existsSync(recent)).to.equal(true);
  });

  it('reports nothing when the staging root does not exist', async () => {
    const result = await collectPreviewStagingGarbage({
      stagingRoot: path.join(stagingRoot, 'missing'),
      maxAgeMs: 0
    });

    expect(result.removed).to.deep.equal([]);
    expect(result.skipped).to.deep.equal([]);
  });
});
