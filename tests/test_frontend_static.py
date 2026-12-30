import re
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
HTML = (ROOT / "static" / "index.html").read_text(encoding="utf-8")
JS = (ROOT / "static" / "js" / "app.js").read_text(encoding="utf-8")
AUDIO_JS = (ROOT / "static" / "js" / "audio.js").read_text(encoding="utf-8")
CSS = (ROOT / "static" / "css" / "style.css").read_text(encoding="utf-8")


class FrontendStaticContractTest(unittest.TestCase):
    def test_javascript_element_references_exist(self):
        html_ids = set(re.findall(r'id="([^"]+)"', HTML))
        js_refs = set(re.findall(r"\$\('([^']+)'\)", JS))
        self.assertEqual(sorted(js_refs - html_ids), [])

    def test_multiplayer_controls_and_dynamic_containers_exist(self):
        for element_id in (
            "max-players-input",
            "waiting-seats",
            "opponent-seats",
            "opponent-guns",
            "go-score",
        ):
            self.assertIn(f'id="{element_id}"', HTML)

    def test_heads_up_only_dom_references_were_removed(self):
        for legacy in ("seat-opp", "opp-hole", "opp-gun-hud", "you ^ 1"):
            self.assertNotIn(legacy, JS)

    def test_music_and_action_voices_are_wired(self):
        for element_id in (
            "bgm-audio", "raise-audio", "call-audio", "check-audio", "allin-audio",
        ):
            self.assertIn(f'id="{element_id}"', HTML)
        for filename in (
            "shanghai-bgm.m4a", "raise.wav", "call.wav", "check.wav", "allin.wav",
        ):
            path = ROOT / "static" / "assets" / "audio" / filename
            self.assertTrue(path.is_file(), filename)
            self.assertGreater(path.stat().st_size, 0, filename)
        self.assertFalse((ROOT / "static" / "assets" / "audio" / "table-bgm.m4a").exists())
        self.assertIn("announce: announce", AUDIO_JS)
        self.assertIn("Sound.announce('raise')", JS)
        self.assertIn("Sound.announce('call')", JS)
        self.assertIn("Sound.announce('check')", JS)
        self.assertIn("Sound.announce('allin')", JS)

    def test_voice_broadcast_settings_are_wired(self):
        for element_id in (
            "voice-modal", "voice-close-btn", "voice-done-btn", "voice-note",
            "lobby-voice-btn", "game-voice-btn",
            "voice-raise-toggle", "voice-call-toggle", "voice-check-toggle", "voice-allin-toggle",
        ):
            self.assertIn(f'id="{element_id}"', HTML)
        for kind in ("raise", "call", "check", "allin"):
            self.assertIn(f'data-voice-setting="{kind}"', HTML)
        self.assertIn("Sound.setVoiceEnabled", JS)
        self.assertIn("getVoiceSettings: getVoiceSettings", AUDIO_JS)
        self.assertIn("bh.voices", AUDIO_JS)
        self.assertIn("voicePrefs[kind] === false", AUDIO_JS)

    def test_mobile_game_rules_button_is_not_hidden(self):
        self.assertIsNone(re.search(r"#game-rules-btn\s*\{\s*display\s*:\s*none", CSS))


if __name__ == "__main__":
    unittest.main()
