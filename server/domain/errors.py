"""웹 계층이 사용자 응답으로 변환하는 오류."""


class DomainError(Exception):
    def __init__(self, code: str, message: str, **details: object):
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details
