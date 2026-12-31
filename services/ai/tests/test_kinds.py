from breeze_ai.kinds import kind_for


def test_the_item_a_row_names_first_wins_over_how_it_is_installed():
    assert kind_for('JUNCTION BOX SINGLE GANG, GALVANIZED STEEL WITH METAL COVER, 3/4" CONDUIT EXTENDED')[0] == "junction"
    assert kind_for('DUPLEX VOICE/DATA OUTLET - SINGLE GANG RECESSED BOX WITH COVER AND 3/4" CONDUIT')[0] == "other"
    assert kind_for('TELEPHONE/VOICE ONLY OUTLET - SINGLE GANG RECESSED BOX, 3/4" CONDUIT')[0] == "other"


def test_rows_that_are_runs_or_merged_with_equipment_keep_their_kind():
    assert kind_for("HOMERUN TO PANEL")[0] == "conduit"
    assert kind_for("CONDUIT TURNED DOWN TO JUNCTION BOX")[0] == "conduit"
    assert kind_for("JUNCTION BOX DISCONNECT SWITCH, '30' INDICATES AMPACITY")[0] == "panel"
    assert kind_for("RECEPTACLE, DUPLEX - NEMA 5-20R")[0] == "receptacle"


def test_devices_whose_rows_say_how_their_box_is_piped_are_counted_not_measured():
    assert kind_for('WALL MOUNTED BIOMETRIC READER (46" MH UNLESS NOTED OTHERWISE). 2-GANG BOX WITH 0.75" CONDUIT') == ("other", "Devices")
    assert kind_for("CCTV SYSTEM WALL MOUNTED CAMERA. 1-GANG BOX WITH 0.75\" CONDUIT TO ABOVE CEILING") == ("other", "Devices")
    assert kind_for('20A-125V DUPLEX RECEPTACLE, NEMA 5-20R. 3/4" CONDUIT')[0] == "receptacle"
    assert kind_for('EMPTY 1" CONDUIT TO PANEL')[0] == "conduit"
    assert kind_for("CONDUIT FOR PHONE CIRCUITRY.")[0] == "conduit"
    # one junction box per door, which the electrician sets
    assert kind_for("ELECTRONIC STRIKE BY OTHERS. CONDUIT PATHWAY FROM DOOR FRAME TO JUNCTION BOX")[0] == "junction"


def test_fire_alarm_devices_are_not_light_fixtures():
    assert kind_for('CEILING MOUNTED FIRE ALARM HORN & SIGNAL LIGHT. # WHEN SHOWN INDICATES CANDELA') == ("other", "Other")
    assert kind_for("FIRE ALARM SPEAKER & SIGNAL LIGHT (88\" AFF)") == ("other", "Other")
    assert kind_for("EMERGENCY LIGHT, BATTERY UNIT")[0] == "troffer"


def test_two_legend_rows_drawn_with_the_same_letters_count_each_mark_once():
    import numpy as np
    from breeze_ai.count import Found, Symbol, _one_per_spot
    a = Symbol("a", "MANUAL SWITCH 120 V", "switch", "Devices", np.zeros((1, 1), np.uint8), set())
    b = Symbol("b", "MANUAL SWITCH 600 V", "switch", "Devices", np.zeros((1, 1), np.uint8), set())
    box = (10.0, 10.0, 20.0, 18.0)
    out = _one_per_spot([Found(a, 1, box, 0, 0.9, {}), Found(b, 1, box, 0, 0.9, {}), Found(b, 1, (40.0, 10.0, 50.0, 18.0), 0, 0.9, {})])
    assert [f.symbol.id for f in out] == ["a", "b"]
