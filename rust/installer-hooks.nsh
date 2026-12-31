; Registers PACSman for DICOM files, and its native messaging host for the RIS extension in Brave.
; /BRAVEEXTENSION=<id> chooses another extension. Later updates keep that choice.
!include LogicLib.nsh

Var BraveExtensionId

!macro RunNativeHost ARGUMENTS
  nsExec::ExecToStack '"$INSTDIR\pacsman-native-host.exe" ${ARGUMENTS}'
  Pop $0 ; exit code, or "error" if it did not start
  Pop $1 ; its message
!macroend

!macro RefreshFileTypes
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

; Offers PACSman for DICOM files. Another app that already opens them stays the default until the user changes it.
; "Unknown" is the Windows class for files without a known extension, which many DICOM files are.
!macro RegisterDicomFiles
  WriteRegStr HKCU "Software\Classes\PACSman.dcm" "" "DICOM image"
  WriteRegStr HKCU "Software\Classes\PACSman.dcm\DefaultIcon" "" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\PACSman.dcm\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr HKCU "Software\Classes\.dcm\OpenWithProgids" "PACSman.dcm" ""
  WriteRegStr HKCU "Software\Classes\.dicom\OpenWithProgids" "PACSman.dcm" ""
  WriteRegStr HKCU "Software\Classes\Unknown\shell\PACSman" "" "Open in PACSman"
  WriteRegStr HKCU "Software\Classes\Unknown\shell\PACSman" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\Unknown\shell\PACSman\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr HKCU "Software\PACSman\Capabilities" "ApplicationName" "PACSman"
  WriteRegStr HKCU "Software\PACSman\Capabilities" "ApplicationDescription" "DICOM viewer"
  WriteRegStr HKCU "Software\PACSman\Capabilities\FileAssociations" ".dcm" "PACSman.dcm"
  WriteRegStr HKCU "Software\PACSman\Capabilities\FileAssociations" ".dicom" "PACSman.dcm"
  WriteRegStr HKCU "Software\RegisteredApplications" "PACSman" "Software\PACSman\Capabilities"
  !insertmacro RefreshFileTypes
!macroend

!macro UnregisterDicomFiles
  DeleteRegKey HKCU "Software\Classes\PACSman.dcm"
  DeleteRegValue HKCU "Software\Classes\.dcm\OpenWithProgids" "PACSman.dcm"
  DeleteRegValue HKCU "Software\Classes\.dicom\OpenWithProgids" "PACSman.dcm"
  DeleteRegKey HKCU "Software\Classes\Unknown\shell\PACSman"
  DeleteRegKey HKCU "Software\PACSman\Capabilities"
  DeleteRegValue HKCU "Software\RegisteredApplications" "PACSman"
  !insertmacro RefreshFileTypes
!macroend

; The Companion service runs from Program Files, so removing it needs an administrator. Its settings and studies stay.
!macro RemoveCompanionService
  ReadRegStr $0 HKLM "SYSTEM\CurrentControlSet\Services\PACSmanCompanion" "ImagePath"
  ${If} $0 != ""
  ${AndIfNot} ${Silent}
    DetailPrint "Removing the PACSman Companion service"
    ExecShellWait "runas" "$INSTDIR\companion\PACSman-Companion.exe" '--remove-service "$LOCALAPPDATA\PACSman\Companion"'
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Versions before 0.2.113 also installed the gateway that the viewer already contains.
  RMDir /r "$INSTDIR\gateway"
  ${GetOptions} $CMDLINE "/BRAVEEXTENSION=" $BraveExtensionId
  !insertmacro RunNativeHost "register $BraveExtensionId"
  DetailPrint "$1"
  !insertmacro RegisterDicomFiles
  ${If} $0 != 0
  ${AndIf} $UpdateMode <> 1
    SetErrorLevel 2
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    ${If} $DeleteAppDataCheckboxState = 1
      !insertmacro RunNativeHost "unregister --forget"
    ${Else}
      !insertmacro RunNativeHost "unregister"
    ${EndIf}
    !insertmacro UnregisterDicomFiles
    !insertmacro RemoveCompanionService
  ${EndIf}
!macroend
