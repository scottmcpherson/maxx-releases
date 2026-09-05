#!/usr/bin/env python3
import json, sys, time
from pathlib import Path
def emit(value):
    print(json.dumps(value), flush=True)
for line in sys.stdin:
    value = json.loads(line)
    if value.get('type') == 'control_request':
        emit({'type':'control_response','response':{'subtype':'success','request_id':value.get('request_id'),'response':{}}})
    elif value.get('type') == 'user':
        emit({'type':'system','subtype':'init','session_id':'review-session'})
        emit({'type':'stream_event','session_id':'review-session','event':{'type':'content_block_delta','index':0,'delta':{'type':'text_delta','text':'before'}}})
        for _ in range(200):
            if Path('release').exists(): break
            time.sleep(.05)
        emit({'type':'stream_event','session_id':'review-session','event':{'type':'content_block_delta','index':0,'delta':{'type':'text_delta','text':'after'}}})
        emit({'type':'result','subtype':'success','session_id':'review-session'})
        break
