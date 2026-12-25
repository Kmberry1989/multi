extends Control
class_name GameMainMenuUI

signal connection_requested(host: String, port: int, token: String, code: String, skin: String, character_name: String)
signal quit_pressed
signal character_changed(character_name: String)

@onready var character_select_ui: CharacterSelectUI = $CharacterSelectUI

var selected_character := "Kyle"
var _service_request: HTTPRequest
var _service_url := ""
var _request_action := ""
var _busy := false

func _ready() -> void:
	character_select_ui.character_selected.connect(_on_character_selected)
	character_select_ui.host_pressed.connect(_create_town)
	character_select_ui.join_pressed.connect(_join_town)
	character_select_ui.quit_pressed.connect(_on_quit_pressed)
	_service_url = str(ProjectSettings.get_setting("multi/session_service_url", "http://127.0.0.1:8787")).trim_suffix("/")
	_service_request = HTTPRequest.new()
	_service_request.timeout = 25.0
	add_child(_service_request)
	_service_request.request_completed.connect(_on_service_request_completed)

func _on_character_selected(character_name: String) -> void:
	selected_character = character_name
	character_changed.emit(character_name)

func _create_town() -> void:
	if _busy:
		return
	if selected_character.is_empty():
		character_select_ui.set_connection_status("Choose your neighbor first.")
		return
	_send_session_request("create", "/api/rooms", {})

func _join_town() -> void:
	if _busy:
		return
	if selected_character.is_empty():
		character_select_ui.set_connection_status("Choose your neighbor first.")
		return
	var code := character_select_ui.get_join_code()
	if code.length() != 8:
		character_select_ui.set_connection_status("Enter the 8-character code your friend shared.")
		return
	_send_session_request("join", "/api/rooms/join", {"code": code})

func _send_session_request(action: String, route: String, payload: Dictionary) -> void:
	_request_action = action
	_busy = true
	character_select_ui.set_connection_status("Creating your private town…" if action == "create" else "Finding your friend’s town…")
	var error := _service_request.request(
		_service_url + route,
		["Content-Type: application/json"],
		HTTPClient.METHOD_POST,
		JSON.stringify(payload)
	)
	if error != OK:
		_busy = false
		character_select_ui.set_connection_status("Could not contact the town service. Check your connection and try again.")

func _on_service_request_completed(result: int, response_code: int, _headers: PackedStringArray, body: PackedByteArray) -> void:
	_busy = false
	var payload: Variant = JSON.parse_string(body.get_string_from_utf8())
	if result != HTTPRequest.RESULT_SUCCESS:
		character_select_ui.set_connection_status("The town service could not be reached. Try again in a moment.")
		return
	if response_code < 200 or response_code >= 300:
		var service_error := str(payload.get("error", "Town connection failed.")) if payload is Dictionary else "Town connection failed."
		character_select_ui.set_connection_status(service_error)
		return
	if not payload is Dictionary or not payload.has("host") or not payload.has("port") or not payload.has("ticket") or not payload.has("code"):
		character_select_ui.set_connection_status("The town service returned an incomplete connection.")
		return
	connection_requested.emit(
		str(payload.host), int(payload.port), str(payload.ticket), str(payload.code), "blue", selected_character.to_lower()
	)

func _on_quit_pressed() -> void:
	quit_pressed.emit()

func get_selected_character() -> String:
	return selected_character

func show_menu() -> void:
	show()

func hide_menu() -> void:
	hide()

func is_menu_visible() -> bool:
	return visible

func set_connection_status(message: String) -> void:
	character_select_ui.set_connection_status(message)
