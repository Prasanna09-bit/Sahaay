# Person A device test card

Target: a real Android phone running Chrome, on a phone-reachable HTTPS demo origin. Pair a caregiver device before testing. Record the phone model, Chrome version, installed Hindi and Kannada voices, and evidence when the run is performed.

No Android device run has been recorded. Before the Android run, grant microphone access and confirm that speech recognition and read-back work in each language.

| # | Scenario | Expected result | Android result |
| --- | --- | --- | --- |
| 1 | Arm, stay silent for 60 seconds | Listening continues | Pending |
| 2 | Background the armed tab, then return | Listening re-arms | Pending |
| 3 | Play loud TV noise while armed | No false alert | Pending |
| 4 | Speak during read-back | No self-transcription loop | Pending |
| 5 | Speak one metre away | Phrase is caught | Pending |
| 6 | Refuse read-back confirmation | App asks again | Pending |
| 7 | Confirm a request | Alert appears and server receipts arrive | Pending |
| 8 | Cancel within five seconds | History retains the request and shows its cancellation receipt | Pending |
| 9 | Revoke mic permission and use buttons | Tap and text requests complete | Pending |
| 10 | Go offline and try to arm | Offline banner appears and receipts reflect server events | Pending |
| 11 | Turn the screen off and back on | Wake lock is reacquired and the banner reflects listening | Pending |
| 12 | Send two consecutive requests | Each request has its own receipts | Pending |
| 13 | Zoom to 200% | Controls and text remain usable | Pending |
| 14 | Run the full flow in Kannada, Hindi, and English | Each flow completes in its selected language | Pending |
