# Change Log

## 1.19.0

### Added

- Add Qt Bridge C# project discovery and multi-project workspace support.
- Resolve explicit and packaged Qt installations for QML tooling.
- Allow workspace, environment, and Qt Core selections to override packaged Qt.
- Discover build-generated QML metadata and track build readiness.
- Provide a public API for project state, builds, metadata changes, and QML
  Preview launch preparation.
- Integrate Qt Bridge projects with the QML Language Server and live preview.
- Integrate Qt Bridge C# project and QML item templates with the Qt New Item
  wizard.
- Debug QML code of Qt Bridge applications with the QML debugger, using
  `${command:qt-csharp.launchTargetPath}` in `launch.json`. Projects created
  from the Qt Bridge C# project template include this configuration.

### Fixed

- Detect Qt Bridge packages that a project references through `Directory.Build.props` or another import, through `GlobalPackageReference`, or with an ID built from a property
- Accept the Qt of Linux distribution packages, also when you select the directory that contains `Qt6Config.cmake`
- Do not ask to select a Qt installation for win-arm64 packages from Qt Bridge 0.5, which bundle Qt
- Tell that open terminals keep the previous `QtDir` when the Qt installation changes
- Enable the QML Preview and QML Profiler after a build on Linux
- Keep a Qt Bridge project while its project file is being written or its evaluation fails
- Evaluate projects again only after a change that affects them, and keep a built project ready for the QML tools
- Update the `Qt Bridge for C# application` template to Qt Bridge 0.5
