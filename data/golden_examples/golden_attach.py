"""黄金通过样例：单UE初始接入与鉴权流程（供 Case Coder 照猫画虎使用）"""
import bts_sdk


def test_golden_ue_attach(bts_node):
    conn = bts_sdk.connect(bts_node["host"])
    imsi = "460000000000001"
    try:
        res = bts_sdk.ue.attach(conn, imsi=imsi)
        assert res["ok"] is True, f"UE attach failed: {res}"

        logs = bts_sdk.log.fetch_recent(conn, seconds=30)
        bts_sdk.log.assert_contains(logs, "RRC_SETUP_COMPLETE")
        bts_sdk.log.assert_contains(logs, "UE_ATTACH_SUCCESS")
    finally:
        bts_sdk.ue.detach(conn, imsi=imsi)
        bts_sdk.cell.reset(conn)
        bts_sdk.disconnect(conn)
