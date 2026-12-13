; Never terminate a running editor. It may have unsaved project changes.
!macro customCheckAppRunning
  checkStudio:
    ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
    ${nsProcess::Unload}
    ${If} $R0 == 0
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Save your changes and close Arction Studio before continuing." /SD IDCANCEL IDRETRY checkStudio
      SetErrorLevel 2
      Quit
    ${EndIf}
!macroend
