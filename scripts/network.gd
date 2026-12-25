extends Node

const SERVER_ADDRESS := "127.0.0.1"
const SERVER_PORT := 8080
const MAX_PLAYERS := 10
const PROFILE_PATH := "user://player_profile.json"
const SERVER_IDLE_TIMEOUT := 300.0

var players: Dictionary = {}
var room_code := ""
var room_token := ""
var room_ticket := ""
var server_port := SERVER_PORT
var _idle_server_time := 0.0
var player_info := {
	"skin": PlayerCharacter.SkinColor.BLUE,
	"character": "kyle",
	"avatar": "kyle",
	"profile_id": "",
	"display_name": "",
}

signal player_connected(peer_id, player_info)
signal server_disconnected
signal connection_failed
signal room_joined(code: String)
signal room_connection_rejected(message: String)

func _ready() -> void:
	_load_or_create_local_profile()
	multiplayer.server_disconnected.connect(_on_server_disconnected)
	multiplayer.connection_failed.connect(_on_connection_failed)
	multiplayer.peer_disconnected.connect(_on_player_disconnected)
	multiplayer.peer_connected.connect(_on_player_connected)
	multiplayer.connected_to_server.connect(_on_connected_ok)

func start_host(_unused_nick: String, skin_color_str: String, character_name: String = "kyle"):
	var peer := ENetMultiplayerPeer.new()
	server_port = int(OS.get_environment("MULTI_SERVER_PORT")) if OS.get_environment("MULTI_SERVER_PORT") != "" else SERVER_PORT
	room_code = OS.get_environment("MULTI_ROOM_CODE")
	room_token = OS.get_environment("MULTI_ROOM_TOKEN")
	var error := peer.create_server(server_port, MAX_PLAYERS)
	if error:
		return error
	multiplayer.multiplayer_peer = peer

	_apply_local_selection(skin_color_str, character_name)
	players.clear()
	players[1] = player_info.duplicate(true)

	if DisplayServer.get_name() == "headless":
		_announce_server_ready()
		return

	player_connected.emit(1, players[1])

func join_game(_unused_nick: String, skin_color_str: String, address: String = SERVER_ADDRESS, character_name: String = "kyle", port: int = SERVER_PORT, ticket: String = "", code: String = ""):
	var peer := ENetMultiplayerPeer.new()
	var error := peer.create_client(address, port)
	if error:
		return error

	multiplayer.multiplayer_peer = peer
	room_code = code
	room_ticket = ticket
	_apply_local_selection(skin_color_str, character_name)

func _apply_local_selection(skin_color_str: String, character_name: String) -> void:
	player_info["skin"] = skin_str_to_e(skin_color_str)
	player_info["character"] = character_name
	player_info["avatar"] = character_name
	_save_local_profile()

func _on_connected_ok() -> void:
	var peer_id := multiplayer.get_unique_id()
	players[peer_id] = player_info.duplicate(true)
	var registration := player_info.duplicate(true)
	registration["room_ticket"] = room_ticket
	register_local_player.rpc_id(1, registration)

func _on_player_connected(_id: int) -> void:
	pass

@rpc("any_peer", "reliable")
func register_local_player(new_player_info: Dictionary) -> void:
	if not multiplayer.is_server():
		return

	var peer_id := multiplayer.get_remote_sender_id()
	if room_token != "" and not await _authorize_room_ticket(str(new_player_info.get("room_ticket", ""))):
		_reject_room_connection.rpc_id(peer_id, "That connection ticket expired. Rejoin with the current town code.")
		return
	var accepted_info := new_player_info.duplicate(true)
	accepted_info.erase("room_token")
	accepted_info.erase("room_ticket")
	players[peer_id] = accepted_info

	for existing_id in players.keys():
		sync_player_to_client.rpc_id(peer_id, int(existing_id), players[existing_id])

	sync_player_to_client.rpc(peer_id, players[peer_id])
	_accept_room_connection.rpc_id(peer_id)

@rpc("authority", "call_local", "reliable")
func sync_player_to_client(peer_id: int, synced_player_info: Dictionary) -> void:
	var first_time := not players.has(peer_id)
	players[peer_id] = synced_player_info.duplicate(true)
	if first_time:
		player_connected.emit(peer_id, players[peer_id])

@rpc("authority", "reliable")
func _accept_room_connection() -> void:
	room_joined.emit(room_code)

@rpc("authority", "reliable")
func _reject_room_connection(message: String) -> void:
	room_connection_rejected.emit(message)
	multiplayer.multiplayer_peer = null

func _on_player_disconnected(id: int) -> void:
	players.erase(id)

func _on_connection_failed() -> void:
	multiplayer.multiplayer_peer = null
	connection_failed.emit()

func _on_server_disconnected() -> void:
	multiplayer.multiplayer_peer = null
	players.clear()
	server_disconnected.emit()

func _process(delta: float) -> void:
	if DisplayServer.get_name() != "headless" or not multiplayer.has_multiplayer_peer() or not multiplayer.is_server():
		return
	if multiplayer.get_peers().is_empty():
		_idle_server_time += delta
		if _idle_server_time >= SERVER_IDLE_TIMEOUT:
			multiplayer.multiplayer_peer.close()
			get_tree().quit()
	else:
		_idle_server_time = 0.0

func get_player_info_for_peer(peer_id: int) -> Dictionary:
	return players.get(peer_id, {})

func _announce_server_ready() -> void:
	var ready_url := OS.get_environment("MULTI_SERVER_READY_URL")
	if ready_url.is_empty():
		return
	var request := HTTPRequest.new()
	request.timeout = 4.0
	add_child(request)
	request.request_completed.connect(func(_result, _code, _headers, _body): request.queue_free(), CONNECT_ONE_SHOT)
	request.request(ready_url, ["Content-Type: application/json"], HTTPClient.METHOD_POST, JSON.stringify({"token": room_token}))

func _authorize_room_ticket(ticket: String) -> bool:
	var authorize_url := OS.get_environment("MULTI_SERVER_AUTHORIZE_URL")
	if authorize_url.is_empty() or ticket.is_empty():
		return false
	var request := HTTPRequest.new()
	request.timeout = 5.0
	add_child(request)
	var request_error := request.request(
		authorize_url,
		["Content-Type: application/json"],
		HTTPClient.METHOD_POST,
		JSON.stringify({"roomToken": room_token, "ticket": ticket})
	)
	if request_error != OK:
		request.queue_free()
		return false
	var result: Array = await request.request_completed
	request.queue_free()
	return int(result[0]) == HTTPRequest.RESULT_SUCCESS and int(result[1]) == 200

func _load_or_create_local_profile() -> void:
	if FileAccess.file_exists(PROFILE_PATH):
		var file := FileAccess.open(PROFILE_PATH, FileAccess.READ)
		if file:
			var parsed = JSON.parse_string(file.get_as_text())
			if parsed is Dictionary:
				player_info["profile_id"] = str(parsed.get("profile_id", ""))
				player_info["display_name"] = str(parsed.get("display_name", ""))
				player_info["character"] = str(parsed.get("character", "kyle"))
				player_info["avatar"] = str(parsed.get("avatar", player_info["character"]))
				if player_info["profile_id"] != "" and player_info["display_name"] != "":
					return

	var generated_id := "%s_%s" % [OS.get_unique_id(), Time.get_unix_time_from_system()]
	if generated_id.begins_with("_"):
		generated_id = "profile_%s" % Time.get_unix_time_from_system()
	var suffix_start := maxi(0, generated_id.length() - 4)
	var generated_name := "Neighbor-%s" % generated_id.substr(suffix_start, generated_id.length() - suffix_start)
	player_info["profile_id"] = generated_id
	player_info["display_name"] = generated_name
	player_info["character"] = "kyle"
	player_info["avatar"] = "kyle"
	_save_local_profile()

func _save_local_profile() -> void:
	var file := FileAccess.open(PROFILE_PATH, FileAccess.WRITE)
	if file:
		file.store_string(JSON.stringify({
			"profile_id": player_info["profile_id"],
			"display_name": player_info["display_name"],
			"character": player_info["character"],
			"avatar": player_info["avatar"],
		}, "\t"))

func skin_str_to_e(s: String):
	match s.to_lower():
		"blue":
			return PlayerCharacter.SkinColor.BLUE
		"yellow":
			return PlayerCharacter.SkinColor.YELLOW
		"green":
			return PlayerCharacter.SkinColor.GREEN
		"red":
			return PlayerCharacter.SkinColor.RED
		_:
			return PlayerCharacter.SkinColor.BLUE
