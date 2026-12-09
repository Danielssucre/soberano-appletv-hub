import unittest
from vtt_utils import srt_to_vtt, parse_first_dialogue_time, shift_vtt_content


class VttUtilsTest(unittest.TestCase):
    def test_srt_to_vtt_cambia_comas_y_agrega_cabecera(self):
        out = srt_to_vtt("1\n00:00:01,500 --> 00:00:03,000\nHola\n")
        self.assertTrue(out.startswith("WEBVTT"))
        self.assertIn("00:00:01.500 --> 00:00:03.000", out)

    def test_srt_to_vtt_no_toca_un_vtt(self):
        self.assertEqual(srt_to_vtt("WEBVTT\n\nx"), "WEBVTT\n\nx")

    def test_primer_dialogo_ignora_efectos(self):
        vtt = "WEBVTT\n\n00:00:02.000 --> 00:00:03.000\n[musica]\n\n00:00:05.250 --> 00:00:06.000\nHola mundo\n"
        self.assertEqual(parse_first_dialogue_time(vtt), 5.25)
        self.assertIsNone(parse_first_dialogue_time("WEBVTT\n"))

    def test_shift_mueve_tiempos_y_no_baja_de_cero(self):
        out = shift_vtt_content("WEBVTT\n\n00:00:10.000 --> 00:00:12.000\nHola\n", 2.5)
        self.assertIn("00:12.500 --> 00:14.500", out)
        self.assertIn("X-TIMESTAMP-MAP", out)
        neg = shift_vtt_content("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHola\n", -5)
        self.assertIn("00:00.000 --> 00:00.000", neg)


if __name__ == "__main__":
    unittest.main()
